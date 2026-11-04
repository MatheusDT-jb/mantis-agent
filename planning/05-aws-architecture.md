# 05 — AWS Architecture (Bedrock as the only AI provider)

> Diagram: [diagrams/aws-architecture.drawio](./diagrams/aws-architecture.drawio)

## 1. Constraints

- **No external providers**: no GitHub/Copilot, no OpenAI/Anthropic direct APIs, no third-party SaaS. All inference goes through **Amazon Bedrock**.
- **No internet egress** from workloads. Every AWS API is reached through **VPC endpoints (PrivateLink)**, and there's no NAT gateway.
- The same application code runs locally and in AWS. Only **adapters** change (ports & adapters from [03 §7](./03-local-architecture.md#7-ai-worker-internals)).

## 2. Component mapping (local → AWS)

| Concern | Local (Aspire) | AWS |
|---|---|---|
| Frontend hosting | Vite dev server / nginx container | **S3** (private bucket) + **CloudFront** (OAC) + **AWS WAF** |
| User authentication | GitHub Device Flow / PAT | **Amazon Cognito** user pool, federated to the corporate IdP (SAML/OIDC, for example Entra ID/AD FS) |
| Backend API + SignalR | `dotnet run` / container | **ECS Fargate** service behind an **internal ALB**, exposed through a **CloudFront VPC origin**. WebSockets supported. **ElastiCache (Valkey)** as SignalR backplane when tasks > 1 |
| AI worker | uvicorn / container | **ECS Fargate** service; autoscaling on SQS queue depth |
| Job dispatch | HTTP `POST /v1/runs` | **SQS** `runs-jobs` (+ DLQ) |
| Progress events | HTTP callback | **SQS** `runs-events` (+ DLQ) consumed by the backend (or EventBridge if fan-out grows) |
| Database | SQLite / PostgreSQL | **Aurora PostgreSQL Serverless v2** (same EF Core Npgsql migrations as Production-style mode) |
| Blob store | folder / SeaweedFS S3 | **S3** `documents` + `artifacts`, SSE-KMS, versioning, **Object Lock (compliance)** for audit artifacts |
| Classification + extraction (Llama) | Ollama + logprobs | **Bedrock Custom Model Import** of Llama 3.x Instruct (open weights) → `InvokeModel` with `"return_logprobs": true` and `response_format` JSON schema. **Same confidence model, no code change beyond the adapter** |
| Laya decision model | In-process in the worker | **Unchanged**: runs in-process in the worker Fargate task (CPU; weights baked into the ECR image). It is a self-hosted encoder, not an AI provider, so Bedrock remains the only provider |
| Investigator + chat agent | GitHub Copilot via Copilot SDK | **Bedrock Converse API** (tool use) with a reasoning model available in the region (for example Claude/Nova/gpt-oss on Bedrock), driven by LangGraph `ChatBedrockConverse` with the **same tool functions** |
| OCR | RapidOCR / Docling in container | Same in-container OCR (an open-source library, not an AI provider). Low-confidence regions are re-read by a **Bedrock vision model** (image input). *Alternative:* Bedrock Data Automation |
| Guardrails | Prompt framing + denied tools | **Bedrock Guardrails** (prompt-attack filter, PII masking in chat) + the same framing |
| Secrets | user-secrets / Aspire params | **Secrets Manager** + **KMS** CMKs |
| Container images | local build | **ECR** (image scanning) |
| Observability | Aspire dashboard (OTel) | **ADOT collector** sidecar → **CloudWatch** (logs/metrics) + **X-Ray** (traces). **Bedrock model invocation logging** → S3/CloudWatch |
| Audit | `AUDIT_EVENT` table | Same table + **CloudTrail** (data events on S3/Bedrock) + Object Lock artifacts |
| IaC / CI-CD | Aspire AppHost | **AWS CDK** (C# or TS) + CodePipeline/CodeBuild (or GitHub Actions with OIDC, if allowed) |

### Why these choices

- **Custom Model Import for Llama** keeps the logprob-based per-field confidence that is central to the design. On-demand Bedrock foundation models don't return token logprobs, so using them would mean replacing `c_llm` with self-consistency sampling, which is slower and costlier.
- **Converse API + LangGraph** for the investigator: the tools are plain Python functions, so they move from the Copilot SDK to Bedrock tool use unchanged.
  *Optional spike:* the Copilot SDK supports **BYOK** with any OpenAI-compatible endpoint, and Bedrock exposes one. If the Copilot runtime can run in BYOK mode with zero GitHub egress (to be verified inside the VPC), the investigator code could stay identical. Otherwise the Bedrock adapter is the default.
- **SQS instead of Step Functions**: the pipeline is already a LangGraph state machine inside the worker. SQS + DLQ gives retries and back-pressure with less moving parts. *Considered:* Step Functions (Distributed Map + task tokens for human review). It's a good fit if the human-review SLA/escalation logic grows.
- **Own review UI instead of Amazon A2I**: the review needs domain-specific context (evidence spans, rule results, confidence breakdown) already modeled in the app. A2I would duplicate it.

## 3. Request flows

### 3.1 Run

```mermaid
sequenceDiagram
  autonumber
  participant U as Operator (browser)
  participant CF as CloudFront + WAF
  participant BE as Backend (Fargate)
  participant DB as Aurora PostgreSQL
  participant S3 as S3 documents/artifacts
  participant Q as SQS runs-jobs
  participant WK as Worker (Fargate)
  participant BR as Bedrock
  participant QE as SQS runs-events
  U->>CF: Upload files (pre-signed S3 PUT URLs from backend)
  CF->>BE: POST /api/runs (Cognito JWT)
  BE->>DB: Create run + steps
  BE->>Q: Enqueue job (run_id, doc keys, golden set version)
  WK->>Q: Long-poll
  WK->>S3: Get documents (VPC gateway endpoint)
  WK->>BR: InvokeModel Llama CMI (classify/extract, return_logprobs)
  WK->>BR: Converse (investigator, tool use) when needed
  WK->>QE: Step / result events
  BE->>QE: Consume → persist → SignalR push (via ElastiCache backplane)
  WK->>S3: Write JSONs + exceptions report (Object Lock)
  BE-->>U: RunCompleted → pop-up + download (pre-signed GET)
```

### 3.2 Chat

Browser → CloudFront → Backend (SignalR) → Worker chat endpoint (internal ALB target or direct service discovery via **ECS Service Connect**) → Bedrock Converse (streaming) with read-only run tools + `propose_correction`.

## 4. Network & security

- **VPC**: 3 AZs, private subnets for app and data, **no IGW/NAT**. Interface endpoints: `bedrock-runtime`, `bedrock`, `sqs`, `secretsmanager`, `kms`, `logs`, `monitoring`, `ecr.api`, `ecr.dkr`, `sts`, `xray`. Gateway endpoint: `s3`.
- **Ingress**: CloudFront (WAF managed rules + rate limiting) → **VPC origin** → internal ALB. No public subnets.
- **IAM**: one task role per service, least privilege:
  - The worker can `bedrock:InvokeModel` only on the imported Llama ARN + the investigator model + the guardrail. It has S3 read on `documents/*`, write on `artifacts/*`, SQS consume `runs-jobs` / send `runs-events`.
  - The backend can read and write Aurora (IAM auth), generate S3 pre-signed URLs, and send to `runs-jobs`.
- **Data protection**: KMS CMKs per data class, TLS everywhere, S3 Block Public Access, Macie on the documents bucket, Object Lock (compliance mode, retention per regulatory policy) for final artifacts.
- **Detection**: GuardDuty, Security Hub, CloudTrail organization trail, Config rules.

## 5. Environments, scaling & cost notes

- Accounts per environment (dev / staging / prod) under AWS Organizations, deployed by CDK pipelines.
- Worker autoscaling: target tracking on `ApproximateNumberOfMessagesVisible`. Scale to zero outside business hours (scheduled).
- Custom Model Import is billed per active model copy (5-minute windows) and scales to zero when idle. That's acceptable for batch-style notice processing; pre-warm before known batch windows.
- Aurora Serverless v2 min ACU tuned for off-hours. ElastiCache only when backend tasks > 1.

## 6. Migration steps from the local stack

1. Implement the AWS adapters behind the existing ports (`BedrockExtractor`, `BedrockInvestigator`, `S3BlobStore`, `SqsJobSource`, `SqsEventSink`), selected by config `PROVIDER=local|aws`.
2. Swap the frontend auth panel (Device Flow/PAT) for the Cognito hosted UI. The third column becomes *Assistant (Bedrock)* with the same Dashboard/Chat switch.
3. Import Llama weights (same family/size validated locally) via Custom Model Import, re-run the calibration (Phase 9), and adjust `policy.yaml` per provider.
4. CDK stacks: `Network`, `Data`, `Messaging`, `Compute`, `Edge`, `Observability`, `Security`.
5. Run the 8-document evaluation in staging. It must match the local decisions before go-live.
