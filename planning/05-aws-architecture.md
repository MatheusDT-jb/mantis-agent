# 05 — AWS Architecture (Bedrock as the only AI provider)

> Diagram: [diagrams/aws-architecture.drawio](../docs/diagrams/aws-architecture.drawio). Page 1 *Runtime*; page 2 *Delivery & options* (pipeline, environments, and how each local option maps to AWS). The README overview with redundancy and the cache evolutions (§7) is [assets/diagrams/aws-architecture.drawio](../assets/diagrams/aws-architecture.drawio).

## 1. Constraints

- **No external providers**: no GitHub/Copilot, no OpenAI/Anthropic direct APIs, no third-party SaaS. All inference goes through **Amazon Bedrock**.
- **No internet egress** from workloads. Every AWS API is reached through **VPC endpoints (PrivateLink)**; there is no NAT gateway.
- The same application code runs locally and in AWS. Only **adapters** change, selected by configuration ([03 §7](./03-local-architecture.md#7-ai-worker-internals)).

## 2. Component mapping (local → AWS)

| Concern | Local (Aspire) | AWS |
|---|---|---|
| Frontend hosting | Vite dev server / nginx container | **S3** (private bucket) + **CloudFront** (OAC) + **AWS WAF** |
| User authentication | GitHub Device Flow / fine-grained PAT (also the Copilot credential) | **Amazon Cognito** user pool federated to the corporate IdP (SAML/OIDC). Bedrock is called with the worker's **IAM task role**, so there is no per-user AI token |
| Backend API + SignalR | `dotnet run` / container | **ECS Fargate** behind an **internal ALB** (WebSockets, SSE) exposed through a **CloudFront VPC origin**. **ElastiCache (Valkey)** as SignalR backplane when tasks > 1 |
| AI worker | uvicorn / container | **ECS Fargate**, autoscaling on SQS queue depth. Image in **ECR** with RapidOCR models (and Laya weights for the Hybrid stack) baked in |
| Job dispatch | HTTP `POST /v1/runs` | **SQS** `runs-jobs` (+ DLQ) |
| Progress + usage events | HTTP callback `/internal/executions/{id}/events` | **SQS** `runs-events` (+ DLQ) consumed by the backend → SignalR |
| Synchronous worker calls | HTTP: chat (SSE), review assistant, preview text, revalidate, model list | **ECS Service Connect** (backend → worker), same endpoints |
| Cancel | HTTP `POST /v1/runs/{id}/cancel` → in-memory flag | Cancel flag on the run in **Aurora**, checked by the worker before every stage (same `RunCancelled` guard) |
| Database | SQLite / PostgreSQL | **Aurora PostgreSQL Serverless v2** (same EF Core Npgsql migrations, run by a one-off **migrator** ECS task) |
| Blob store | folder / SeaweedFS (S3 API) | **S3** `documents` + `artifacts`, SSE-KMS, versioning, **Object Lock (compliance)** for audit artifacts |
| Hybrid extraction (Llama) | Ollama + token logprobs | **Bedrock Custom Model Import** of Llama 3.x Instruct → `InvokeModel` with `return_logprobs` and a JSON schema. **Same confidence model** |
| Laya decision model (Hybrid classifier) | In-process in the worker | **Unchanged**: in-process in the worker task (CPU), weights baked into the image. A self-hosted encoder, not an AI provider |
| Copilot-only pipeline, investigator, chat, review assistant | GitHub Copilot via the Copilot SDK, model per step | **Bedrock Converse API** (tool use, structured output, image input) with the model per step chosen in Run settings from the models enabled in the account. Same tool functions |
| OCR | RapidOCR in the worker | Same (an open-source library, not an AI provider). Low-confidence scans are re-read by a Bedrock vision model (image input) |
| Guardrails | Untrusted-data framing + denied built-in tools | **Bedrock Guardrails** (prompt-attack filter, PII masking in chat) + the same framing |
| Telemetry page | Copilot `assistant.usage` (tokens, AI credits) + local calls at $0 | Same page: tokens from Bedrock response metadata × a configurable **price table (USD) per model**; CloudWatch metrics and Cost Explorer tags per environment |
| Secrets | Aspire parameters | **Secrets Manager** + **KMS** CMKs |
| Observability | Aspire dashboard (OTel) | **ADOT collector** → **CloudWatch** + **X-Ray**; **Bedrock model invocation logging** → S3/CloudWatch |
| Audit | `AUDIT_EVENT` table | Same table + **CloudTrail** (data events on S3/Bedrock) + Object Lock artifacts |
| Start / stop scripts | `start.*` (stop, set up, run), `destroy.*` | **AWS CDK** + **CodePipeline**: `cdk deploy` per account; `cdk destroy` for dev / per-PR stacks |
| End-to-end tests | `e2e/` Playwright suite + HTML report | Same suite in a **CodeBuild** stage against staging; report stored in S3 |

### 2.1 Pipeline modes on AWS

Run settings keep the same two modes; only the providers change:

| Step | Hybrid | Bedrock only (= Copilot only) |
|---|---|---|
| Parse / OCR | RapidOCR in the worker | RapidOCR in the worker |
| Classify | **Laya** in-process + keyword guard | Bedrock Converse model + keyword guard (self-reported confidence capped at 0.90 unless corroborated) |
| Extract | **Llama via Custom Model Import** (token logprobs) | Bedrock Converse model (confidence ≤ 0.90, page images for scans) |
| Investigate · chat · review assistant | Bedrock Converse model | Bedrock Converse model |

The **models profile** becomes a deployment choice (CDK context `models=hybrid|bedrock`). The *bedrock* profile skips the Custom Model Import copy (no idle cost) and Laya (smaller image, `CAE_LOCAL_MODELS=0`), and rejects Hybrid runs, exactly like `-Models Copilot` locally.

### 2.2 Local options → AWS

| Local option / tool | AWS counterpart |
|---|---|
| `start.ps1 -Mode Dev \| Prod` | `cdk deploy` to the dev / staging / prod account. Production-style is already the AWS shape (PostgreSQL, S3 API, containers, migrator) |
| `-Models Local \| Copilot` | CDK context `models=hybrid \| bedrock` (§2.1) |
| Run settings: pipeline + model per step | Unchanged UI. Model lists come from the Bedrock models enabled in the account plus the imported Llama ARN |
| `-Data Clean \| Initial` | Seed task off / on: a one-off ECS task loads the sample notices and the default golden set (dev / staging only). Per-PR stacks start empty |
| `destroy.ps1` (`-Keep*`) | `cdk destroy` for dev and per-PR stacks. Production data stores use `RemovalPolicy.RETAIN` and deletion protection (≈ `-KeepVolumes` / `-KeepData`) |
| Copilot sign-in (Device Flow / PAT) | Cognito (corporate IdP). AI access is granted by IAM, not by the user's token |
| Aspire dashboard · `e2e/` suite | CloudWatch + X-Ray · CodeBuild runs the Playwright suite against staging |

### Why these choices

- **Custom Model Import for Llama** keeps the logprob-based per-field confidence that is central to the Hybrid design. On-demand Bedrock models don't return token logprobs; that is exactly the Copilot-only situation, already handled by capped self-reported confidence plus deterministic corroboration.
- **Converse API** for every agent: the tools are plain Python functions, so they move from the Copilot SDK to Bedrock tool use unchanged.
- **SQS instead of Step Functions**: the pipeline is already a LangGraph state machine inside the worker; SQS + DLQ gives retries and back-pressure with fewer moving parts. *Considered:* Step Functions (Distributed Map + task tokens for human review) if review SLAs / escalations grow.
- **Own review UI instead of Amazon A2I**: the review needs domain context (evidence spans, rule results, confidence breakdown, review assistant) already modeled in the app.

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
  U->>CF: Upload files (pre-signed S3 PUT URLs from the backend)
  CF->>BE: POST /api/runs (Cognito JWT, pipeline mode, models)
  BE->>BE: Mode allowed for this deployment? (else 400)
  BE->>DB: Create run + steps
  BE->>Q: Enqueue job (run_id, document keys, golden set version, settings)
  WK->>Q: Long-poll
  WK->>S3: Get documents (gateway endpoint)
  loop each document, each stage
    WK->>DB: Cancel requested? (stop with RunCancelled)
    WK->>BR: Hybrid: InvokeModel Llama CMI · Bedrock only: Converse classify / extract
    WK->>QE: Step + usage events
  end
  WK->>BR: Converse investigator (tool use) for uncertain documents
  BE->>QE: Consume → persist (AI usage too) → SignalR push (ElastiCache backplane)
  WK->>S3: Write JSONs + exceptions report (Object Lock)
  BE-->>U: runCompleted → pop-up + downloads (pre-signed GET)
```

### 3.2 Chat, review assistant and preview

Browser → CloudFront → Backend → Worker over **ECS Service Connect**:

- **Chat**: SSE stream from Bedrock Converse (streaming) with the read-only run tools + `propose_correction`.
- **Review assistant**: one Converse call without tools; the proposal is applied through the normal resolve endpoint and revalidated.
- **Preview text**: the worker parses the document from S3 and the backend caches the result by SHA-256. PDFs and images are streamed straight from S3 through pre-signed URLs.

## 4. Network & security

- **VPC**: 3 AZs, private subnets for app and data, **no IGW/NAT**. Interface endpoints: `bedrock-runtime`, `bedrock`, `sqs`, `secretsmanager`, `kms`, `logs`, `monitoring`, `ecr.api`, `ecr.dkr`, `sts`, `xray`. Gateway endpoint: `s3`.
- **Ingress**: CloudFront (WAF managed rules + rate limiting) → **VPC origin** → internal ALB. No public subnets.
- **IAM**: one task role per service, least privilege:
  - The worker can `bedrock:InvokeModel*` / `Converse*` only on the imported Llama ARN, the allowed Converse models and the guardrail. It has S3 read on `documents/*`, write on `artifacts/*`, SQS consume `runs-jobs` / send `runs-events`.
  - The backend reads and writes Aurora (IAM auth), generates S3 pre-signed URLs, sends to `runs-jobs`, and consumes `runs-events`.
- **Data protection**: KMS CMKs per data class, TLS everywhere, S3 Block Public Access, Macie on the documents bucket, Object Lock (compliance mode, retention per regulatory policy) for final artifacts.
- **Detection**: GuardDuty, Security Hub, CloudTrail organization trail, Config rules.

## 5. Environments, delivery, scaling & cost

- **Accounts per environment** (dev / staging / prod) under AWS Organizations. CDK stacks: `Network`, `Security`, `Data`, `Messaging`, `AI` (Custom Model Import, Guardrails), `Compute` (ECS services + one-off tasks), `Edge`, `Observability`.
- **CodePipeline**: source → build + unit tests (pytest, xUnit, `tsc`, oxlint; images to ECR with scanning) → `cdk synth` (cdk-nag) → deploy dev → deploy staging (seed task) → **Playwright e2e suite** (CodeBuild, report to S3) → manual approval (the 8-document evaluation must match local) → deploy prod (no seed, data retained).
- Worker autoscaling: target tracking on `ApproximateNumberOfMessagesVisible`; scale to zero outside business hours (scheduled).
- Custom Model Import is billed per active model copy (5-minute windows) and scales to zero when idle. That's acceptable for batch-style notice processing; pre-warm before known batch windows, or deploy the *bedrock* models profile where Hybrid isn't needed.
- Aurora Serverless v2 min ACU tuned for off-hours. ElastiCache only when backend tasks > 1.

## 6. Migration steps from the local stack

1. Implement the AWS adapters behind the existing seams, selected by config `PROVIDER=local|aws`:
   - `BedrockExtractor` (Llama CMI), `BedrockPipeline` (Converse classify / extract for the Bedrock-only mode), `BedrockInvestigator` (`ports/investigator.py`), and Bedrock versions of the chat agent and review assistant;
   - `S3BlobStore`, `SqsJobSource`, `SqsEventSink`, plus the Aurora cancel-flag check.
2. Swap the frontend auth panel (Device Flow / PAT) for the Cognito hosted UI. The third column becomes *Assistant (Bedrock)* with the same Dashboard / Chat switch; model pickers list Bedrock models.
3. Telemetry: replace the AI-credit conversion with the per-model price table; keep the same `AI_USAGE` rows and Telemetry page.
4. Import the Llama weights (same family/size validated locally) via Custom Model Import, re-run the Laya and policy calibration, and adjust `policy.yaml` per provider.
5. CDK stacks and pipeline (§5); run the 8-document evaluation and the e2e suite in staging. They must match the local results before go-live.

## 7. Redundancy and cache evolutions

![AWS overview with redundancy and cache evolutions](../assets/diagrams/aws-architecture.png)

### 7.1 Inside the primary region (sa-east-1)

| Layer | Redundancy | What happens on failure |
|---|---|---|
| Edge | CloudFront and WAF are global; Route 53 health checks the ALB origin | An unhealthy origin flips DNS to the DR region (§7.2) |
| Backend | ECS service with tasks in **at least 2 AZs** behind the internal ALB; SignalR uses the ElastiCache backplane when tasks > 1 | The ALB drains the failed task, ECS replaces it; browsers reconnect to SignalR automatically |
| AI worker | ECS service in **at least 2 AZs**, scaled on `runs-jobs` depth | SQS visibility timeout returns the message; another task resumes the document. Poison messages land in the **DLQ** after N attempts and the run shows the document as failed (→ `HUMAN_REVIEW`, never a guess) |
| Queues | SQS is regional (replicated across 3 AZs) | Transparent |
| Database | **Aurora Multi-AZ**: writer in AZ A, reader in AZ B on the same cluster volume (6 copies across 3 AZs) | Automatic failover to the reader in ~30 s; EF Core retries transient errors |
| Files | S3 (11 nines, 3 AZs), versioning, Object Lock on final artifacts | Transparent; an overwritten or deleted object is recoverable from a prior version |
| Cache | ElastiCache (Valkey) with a replica in the other AZ and Multi-AZ failover | The replica is promoted; a cold cache only costs model calls, never correctness |
| Backups | Aurora PITR (35 days) + **AWS Backup** with a cross-region copy | Restore to a point in time, in either region |

### 7.2 Disaster recovery (us-east-1, pilot light)

- **Aurora Global Database**: a secondary cluster with storage-level replication (typical lag < 1 s, so RPO ≈ 1 s).
- **S3 Cross-Region Replication** for `documents` and `artifacts` (the destination buckets also have Object Lock enabled), **ECR replication** for the images.
- **ECS services deployed with 0 tasks** by the same CDK app; the imported Llama and the Converse models enabled in that region.
- **Failover**: Route 53 health checks fail → runbook (or a Step Functions automation) promotes the Aurora secondary, scales the ECS services up and lets DNS point to the DR CloudFront origin. RTO target: minutes. In-flight runs are re-queued from the database state (each document is idempotent by SHA-256).
- Bedrock model availability differs per region; the DR region must enable the same models before it counts as a valid target (checked by the staging pipeline).

### 7.3 Cache evolutions

Not needed for the 8-notice case, and none of them changes a result: every key includes the versions that could change the output, so a stale entry is impossible by construction.

| # | Where | What is cached | Key / invalidation | Gain |
|---|---|---|---|---|
| **C1** | ElastiCache (Valkey) | The full per-document result, plus the SignalR backplane | `sha256(document) + pipeline_version + policy_profile + golden_set_version + models` | An identical notice (same file sent by two custodians, or re-run of an unchanged batch) skips parsing and every model call |
| **C2** | CloudFront | Frontend assets, page images served through signed URLs | Content-hashed asset names; signed URL expiry | Lower latency and less backend load on the review screen |
| **C3** | Bedrock prompt caching | The investigator's system prompt and tool definitions (identical on every call) | Managed by Bedrock (prompt prefix) | Lower input cost and latency for every investigation |
| **C4** | Worker memory | Parsed text / OCR per document and the golden set | `sha256(document)` / `golden_set_version` | Re-validation after a human correction doesn't re-read or re-OCR the document |

What stays **uncached on purpose**: the rule engine and routing (cheap, and they must always run against the current record), and anything a reviewer changed (corrections always trigger a fresh validation).
