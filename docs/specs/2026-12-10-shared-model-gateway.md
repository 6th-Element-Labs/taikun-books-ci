# Shared LiteLLM gateway for Books

Status — scoped for a future release.

## Product decision

Use the Act and ActionEngine pattern for Books. Run LiteLLM as a shared remote gateway. Each Books installation retains its own accounting data, evidence, identities, intake jobs and approval rules. Each installation connects to the gateway as an authenticated workload. Keep low-cost Lightsail hosting available for Books instances.

The existing network deployment provides a reference. Application servers use an upstream gateway URL and a dedicated key. Named model routes, workflow audit receipts, and operator monitoring follow the same contracts across deployments. Books should reuse the existing platform components and identity conventions. Choose the Books gateway deployment and capacity separately from existing Act and customer lanes.

## What users see

- Books administrators open **Workspace → Model Usage** to see calls, tokens, estimated cost, failures and latency by workflow. Each row can be traced to a run in that Books instance.
- Platform operators see health, usage and alerts for each participating Books host, tenant and environment in Act. They can follow a failed or expensive run from its Books intake job through the gateway and provider.
- Customers can finish company setup and process drafts while AI is unavailable. A receipt stays in the normal review and retry flow. Ledger posting retains its current approvals.

## Design

| Boundary | Proposed behavior |
| --- | --- |
| Books workload | Use the existing OpenAI-compatible base URL and named receipt route. Store a gateway service credential per Books installation and environment. Support rotation and revocation. Bookkeeping and MCP authentication stay on the Books host. |
| Shared LiteLLM | Expose one TLS inference endpoint for admitted workloads. Restrict each virtual key to its tenant, environment and allowed models. Apply per-key request limits and spend limits. Keep administration on a separate restricted path. Use the authenticated key mapping as the source of tenant and host identity. |
| Provider credentials | Keep approved platform provider credentials in the gateway secret store. For customer-provided keys, preserve customer-specific credential custody and route isolation. Qualify that path before moving a customer that uses its own key. |
| Workflow receipts | Send an opaque workflow and run identifier from Books and capture a gateway call identifier. Link those records using the existing Atlas LLM Audit receipt conventions. Distinguish a Books run from each model attempt. Save usage, estimated cost, model, latency and outcome. Reconcile duplicate and retried telemetry by call ID. |
| Data handling | Receipt content is sent for inference. Keep document text, attachments, prompts, completions, and provider keys out of central operational logs and traces. Return per-company usage views only to authorized operators and administrators. |
| Network | Use authenticated outbound HTTPS so the gateway move can happen without moving a Books ledger or changing its public URL. Use private connectivity where the AWS account and network support it. Keep gateway administration and telemetry collection access restricted. |
| Reliability | Bound per-tenant concurrency to protect small customers during bursts. Separate upstream failure, invalid documents and gateway failure in the audit. Buffer and retry metadata delivery. For broader rollout, qualify multiple replicas, Postgres recovery and shared rate-limit counters before raising load. |

## Act monitoring

Reuse Atlas LLM Audit for per-workflow model receipts. Use LiteLLM gateway metrics for provider errors, token rates, latency, rate limits, replica health and metering failures. Use host and app monitoring for Books readiness, intake queue age, backup freshness and security events. Test both an alarm and its recovery through the existing Act operating path. Keep a controlled synthetic receipt check for the whole path.

## Delivery order and acceptance

1. **Inventory parity.** Record the existing Act and prod/preprod key, route, audit and alert contracts. Select a supported shared deployment for Books and validate edition limits for the controls it uses. Record its fixed operating cost and provider pricing source.
2. **Pilot one Books instance.** Keep its public URL and ledger in place. Switch inference by configuration. Verify a synthetic receipt and vendor bill reach draft review and show matching calls, tokens and estimated cost in Books and Act. Verify an outage returns a recoverable intake state. Prove rollback through the previous route.
3. **Prove two-tenant isolation.** Provision two independent workloads. Verify scoped model access, independent limits, revocation, cost attribution, and that each customer sees only its own usage. Check that a gateway credential grants no Books or MCP access. Verify that prompts and attachments are absent from monitoring storage.
4. **Scale the fleet.** Exercise 10, 100 and 1,000 simulated workloads, including receipt bursts, retries, replica loss and audit backlogs. Use observed call concurrency, queue age and cost to approve capacity. Verify Lightsail regional vCPU quotas and automate host releases, credential rotation and restore drills before expanding.

## Economics

In N. Virginia, the current 1 GB Linux Lightsail bundle lists at $7/month. Plishka's separate 4 GB EC2 host, disk and public IPv4 are approximately $30.74/month at on-demand rates. For the $40–50 subscription target, model the base subscription with low-cost accounting hosts, a share of the gateway, backups, support and a measured model allowance. Measure peak usage and provider cost before setting an included receipt volume. Reserve dedicated gateway or host capacity for customers who need it.

Sources: [Lightsail bundles](https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-bundles.html), [Lightsail quotas](https://docs.aws.amazon.com/general/latest/gr/lightsail.html), [LiteLLM tenant model](https://docs.litellm.ai/docs/proxy/multi_tenant_architecture), [LiteLLM high availability](https://docs.litellm.ai/docs/proxy/deploy/ha/overview).
