# AWS services of the Mantis architecture

What each AWS service in the proposed architecture does, why it was chosen, and what it replaces from the local stack.
Diagrams: [aws-architecture.drawio](./diagrams/aws-architecture.drawio) (page 1 runtime, page 2 delivery and how each
local option maps) and the overview with redundancy and cache evolutions
([assets/diagrams/aws-architecture.drawio](../assets/diagrams/aws-architecture.drawio)). A shorter summary is in
[ARCHITECTURE.md](../ARCHITECTURE.md#aws-version).

> This is a **proposal**. It has not been deployed: the application code is the same locally and on AWS, and only the
> adapters change (`PROVIDER=local|aws`). Primary region: **sa-east-1**; disaster recovery: **us-east-1** (pilot light).

## Design rules that explain the choices

1. **Amazon Bedrock is the only AI provider.** No GitHub/Copilot, no OpenAI/Anthropic direct APIs, no third-party SaaS.
2. **No internet egress.** Workloads run in private subnets with no internet gateway and no NAT gateway; every AWS API is
   reached through VPC endpoints (PrivateLink).
3. **One role per service, least privilege.** AI access is granted by IAM to the worker, not by a per-user token.
4. **Same code, different adapters.** The pipeline stays a LangGraph state machine inside the worker.

## Overview

```
Users ─► CloudFront + WAF ─► S3 (SPA)                 Cognito (corporate IdP)
                         └─► internal ALB ─► ECS Fargate: Backend ─► Aurora PostgreSQL
                                                     │  ▲       │       ElastiCache (SignalR)
                                              SQS jobs  SQS events   Service Connect (chat, assistant, preview)
                                                     ▼  │       ▼
                                             ECS Fargate: AI Worker ─► Bedrock (Custom Model Import, Converse, Guardrails)
                                       (RapidOCR, Laya in-process)  └► S3 documents / artifacts
          VPC with private subnets only; every AWS API reached through VPC endpoints
```

## 1. Edge and front end

| Service | What it does here | Replaces locally |
|---|---|---|
| **Amazon CloudFront** | Single public entry point. Serves the web app and the page images (signed URLs) from the edge and forwards `/api`, SignalR (WebSockets) and SSE to the backend through a **VPC origin**, so the load balancer needs no public address. | Vite dev server / nginx |
| **AWS WAF** | Attached to CloudFront: managed rule sets and rate limiting against abusive traffic, including sign-in attempts. | The app's own per-IP rate limits (kept as a second layer) |
| **Amazon S3** (frontend bucket) | Private bucket holding the built single-page app. Only CloudFront can read it (Origin Access Control). | nginx static files |
| **Amazon Route 53** | DNS plus health checks of the origin. When the primary region is unhealthy, DNS flips to the disaster-recovery region. | none |

## 2. Identity and access

| Service | What it does here | Replaces locally |
|---|---|---|
| **Amazon Cognito** | User pool federated to the corporate identity provider (SAML/OIDC): people sign in with their corporate identity and the backend validates the Cognito JWT on every call. | Mantis accounts (email + password) and the GitHub sign-in. How the local OAuth device flow of the `mantis` CLI and MCP clients maps onto Cognito is still to be decided |
| **AWS IAM** | One **task role** per service. The worker may call `bedrock:InvokeModel*` / `Converse*` only on the imported Llama model, the allowed Converse models and the guardrail, read `documents/*`, write `artifacts/*`, consume `runs-jobs` and send to `runs-events`. The backend reads and writes Aurora (IAM authentication), creates S3 pre-signed URLs, sends to `runs-jobs` and consumes `runs-events`. | GitHub Copilot token per user |
| **AWS Organizations** | Separate accounts for dev, staging and prod, so a mistake in one environment cannot touch another. | none |

## 3. Compute

| Service | What it does here | Replaces locally |
|---|---|---|
| **Amazon ECS on AWS Fargate** | Runs the three container workloads with no servers to manage: the **backend** (ASP.NET Core API + SignalR), the **AI worker** (Python pipeline) and one-off tasks (the **migrator** for EF Core migrations and, in dev/staging only, the **seed** task with the sample notices and default golden records). The backend and the worker run in at least 2 availability zones. | `dotnet run`, uvicorn, Docker containers |
| **Application Load Balancer (internal)** | Spreads API traffic over the backend tasks, supports WebSockets and SSE, drains failed tasks. Reachable only from CloudFront's VPC origin. | the backend's local port |
| **ECS Service Connect** | Service-to-service calls from the backend to the worker for the synchronous features: chat (SSE), review assistant, document preview text, revalidation, model list. | direct HTTP between processes |
| **Amazon ECR** | Stores the container images with scanning on push. The worker image has the **RapidOCR models** (and the **Laya** weights for the Hybrid stack) baked in, so nothing is downloaded at start. Images are replicated to the DR region. | local image builds |
| **Amazon ElastiCache (Valkey)** | SignalR **backplane** so progress events reach the right browser when the backend has more than one task. Also the home of the future per-document result cache (C1). Only deployed when backend tasks > 1; has a replica in a second AZ. | in-process SignalR |

## 4. Messaging

| Service | What it does here | Replaces locally |
|---|---|---|
| **Amazon SQS** `runs-jobs` | The backend enqueues one job per run (run id, document keys, golden set version, settings). Workers long-poll it. **Worker autoscaling** follows `ApproximateNumberOfMessagesVisible`, and scales to zero outside business hours. | HTTP `POST /v1/runs` |
| **Amazon SQS** `runs-events` | The worker publishes step and AI-usage events; the backend consumes them, stores them and pushes them to browsers through SignalR. | HTTP callbacks `/internal/executions/{id}/events` |
| **SQS dead-letter queues** | A message that fails N times lands here instead of looping. The run then shows that document as failed and routes it to `HUMAN_REVIEW`, never to a guessed value. | none |

Why SQS and not Step Functions: the pipeline is already a state machine inside the worker, so a queue with a DLQ gives
retries and back-pressure with fewer moving parts. Step Functions stays an option if review SLAs and escalations grow.

## 5. Data

| Service | What it does here | Replaces locally |
|---|---|---|
| **Amazon Aurora PostgreSQL Serverless v2** | System of record: runs, executions, documents, records, reviews, corrections, chat, AI usage and the audit table, scoped per account. It also holds the **cancel flag** of a run, which the worker checks before every stage. Multi-AZ (writer + reader, automatic failover in about 30 s), point-in-time recovery for 35 days, capacity tuned down off-hours. Same EF Core Npgsql migrations as the local Production-style stack. | SQLite / PostgreSQL container |
| **Amazon S3** `documents` + `artifacts` | `documents`: the uploaded notices. `artifacts`: output JSONs and the exceptions report. SSE-KMS, versioning, Block Public Access; browsers upload and download through short-lived **pre-signed URLs**. | blob folder / SeaweedFS |
| **S3 Object Lock (compliance mode)** | Final artifacts cannot be changed or deleted during the retention period set by the regulatory policy: the audit evidence of what was decided. | none |
| **Amazon Macie** | Scans the documents bucket for sensitive data and misplaced files. | none |
| **AWS Backup** | Scheduled backups with a **cross-region copy**, so a restore is possible in either region. | none |

## 6. AI (Amazon Bedrock)

| Capability | What it does here | Replaces locally |
|---|---|---|
| **Custom Model Import** (Llama 3.x Instruct) | Hybrid-mode extraction through `InvokeModel` with `return_logprobs` and a JSON schema. On-demand Bedrock models do not return token logprobs, and the **per-field confidence** of Hybrid mode is built on them, so the model is imported. Billed per active copy and scales to zero when idle; skipped in the `bedrock` profile. | Ollama + Llama |
| **Converse API** | Every agent: the Bedrock-only classify and extract steps, the **investigator** (tool use on uncertain documents), the **chat** (streaming, read-only run tools + `propose_correction`) and the **review assistant**. Tools are plain Python functions that move over unchanged; the model per step is chosen in Run settings from the models enabled in the account. Image input is used for scans and for re-reading low-confidence OCR. | GitHub Copilot SDK |
| **Bedrock Guardrails** | Prompt-attack filter and PII masking in chat, on top of the existing framing of documents as untrusted data. | untrusted-data framing + denied built-in tools |
| **Prompt caching** | The investigator's system prompt and tool definitions are identical on every call, so Bedrock caches the prefix: lower input cost and latency. | none |
| **Model invocation logging** | Records Bedrock calls to S3/CloudWatch for audit. | local AI-usage log |

**Not AWS services, kept in the worker task:** RapidOCR (open-source OCR) and **Laya** (a self-hosted ~650 MB encoder that
classifies the notice type on CPU). Neither is an AI provider, and neither needs internet access.

## 7. Network and security

| Service | What it does here |
|---|---|
| **Amazon VPC** | Three AZs, private subnets for app and data, **no internet gateway and no NAT**. No public subnets. |
| **VPC endpoints (PrivateLink)** | Interface endpoints for `bedrock-runtime`, `bedrock`, `sqs`, `secretsmanager`, `kms`, `logs`, `monitoring`, `ecr.api`, `ecr.dkr`, `sts`, `xray`, and a gateway endpoint for `s3`: how workloads reach AWS without leaving the network. |
| **AWS KMS** | Customer-managed keys per data class (S3, Aurora, queues, secrets). |
| **AWS Secrets Manager** | The application's secrets (for example the internal key and the encryption master key), injected into tasks at start; never in the repository. Replaces the Aspire parameters / user secrets. |
| **AWS CloudTrail** | Organization trail with data events on S3 and Bedrock: who touched which object or model. Complements the in-app `AUDIT_EVENT` table. |
| **Amazon GuardDuty**, **AWS Security Hub**, **AWS Config** | Threat detection, a consolidated findings view and configuration-drift rules. |

## 8. Observability and cost

| Service | What it does here | Replaces locally |
|---|---|---|
| **AWS Distro for OpenTelemetry (ADOT) collector** | Receives the OpenTelemetry traces and metrics that the services already emit. | Aspire dashboard |
| **Amazon CloudWatch** | Logs, metrics and alarms (queue depth, DLQ size, task health). Bedrock token counts are published as metrics. | Aspire dashboard |
| **AWS X-Ray** | Request traces across backend → queue → worker → Bedrock. | Aspire dashboard |
| **AWS Cost Explorer** (tags per environment) | Cost per environment. The in-app **Telemetry** page keeps working: tokens from Bedrock response metadata × a configurable USD price table per model. | Copilot `assistant.usage` credits |

## 9. Delivery

| Service | What it does here | Replaces locally |
|---|---|---|
| **AWS CDK** | The whole infrastructure as code, in stacks: `Network`, `Security`, `Data`, `Messaging`, `AI`, `Compute`, `Edge`, `Observability`. `cdk deploy` per account; `cdk destroy` for dev and per-PR stacks; production data stores are retained with deletion protection. The deployment choice `models=hybrid\|bedrock` replaces the local `-Models Local\|Copilot`. **cdk-nag** checks the synthesized templates. | `start.*` / `destroy.*` scripts |
| **AWS CodePipeline** | Source → build and unit tests (pytest, xUnit, `tsc`, oxlint; images to ECR with scanning) → `cdk synth` → deploy dev → deploy staging (with the seed task) → end-to-end suite → **manual approval** (the 8-document evaluation must match the local result) → deploy prod. | manual local runs |
| **AWS CodeBuild** | Runs the Playwright end-to-end suite against staging and stores the HTML report in S3. | `e2e/` run on a laptop |

## 10. Resilience

**Inside sa-east-1:** CloudFront and WAF are global; the backend and worker run in at least 2 AZs; SQS, S3 and Aurora's
storage are replicated across AZs; ElastiCache has a replica; a failed worker task returns its message to SQS and another
task resumes the document (each document is idempotent by its SHA-256).

**Disaster recovery in us-east-1 (pilot light):**

| Service | Role in DR |
|---|---|
| **Aurora Global Database** | Secondary cluster with storage-level replication (lag under 1 s, so RPO ≈ 1 s). |
| **S3 Cross-Region Replication** | `documents` and `artifacts` replicated into buckets that also have Object Lock. |
| **ECR replication** | Images already in the DR region. |
| **ECS** | The same CDK app deploys the services with **0 tasks**; a failover scales them up. |
| **Route 53** | Failing health checks trigger the runbook (promote Aurora, scale ECS, point DNS to the DR CloudFront origin). RTO target: minutes. |

Bedrock model availability differs per region, so the DR region must have the same models enabled before it counts as a
valid target; the staging pipeline checks it.

## 11. Considered and not used

| Service | Why not |
|---|---|
| **NAT gateway / internet gateway** | Contradicts the no-egress rule; everything goes through VPC endpoints. |
| **AWS Step Functions** | The state machine already lives in the worker; kept as an option for review SLAs, and for automating the DR failover. |
| **Amazon A2I (human review)** | The review needs domain context (evidence spans, rule results, confidence breakdown, review assistant) that the app already models. |
| **Any external AI API** | Bedrock is the only AI provider. |

## 12. How a run flows through the services

1. The browser uploads files directly to **S3** with pre-signed URLs (through **CloudFront** + **WAF**).
2. The backend (**ECS Fargate**) validates the **Cognito** JWT, creates the run in **Aurora**, and puts a job on **SQS** `runs-jobs`.
3. A worker task (**ECS Fargate**) takes the job, reads documents from **S3**, and for each document and stage checks the cancel flag in **Aurora**.
4. The worker parses and OCRs in-process, then calls **Bedrock**: Custom Model Import (Hybrid) or Converse (Bedrock-only) for classify and extract, and Converse with tools to investigate uncertain documents.
5. Each step and its token usage goes to **SQS** `runs-events`; the backend stores it in **Aurora** and pushes it to the browser over **SignalR** (backed by **ElastiCache**).
6. The worker writes the JSON outputs and the exceptions report to **S3** `artifacts` (**Object Lock**), and the run completes.
7. Throughout, logs, metrics and traces flow to **CloudWatch** and **X-Ray** through the ADOT collector, and **CloudTrail** records data access.
