---
status: "accepted"
date: 2026-12-10
decision-makers: "Roman" 
---

# Enforce Branch Protection on `main` and Automated CD Without Runner SSH or DB Access

## Context and Problem Statement

The repository needs a reliable release and deployment workflow across pull requests, the `main` branch, GitHub Actions workflows, and staging/production deployment targets. Without branch protection rules, broken pull requests can land on `main` and destabilize subsequent releases, while manual staging deployments introduce human error and delay feedback. Furthermore, granting GitHub Actions runners direct SSH access to deployment/production hosts or direct database credentials to `staging` and `prod` expands the security blast radius and increases credential management risk.

## Decision Drivers

- Keep `main` green and block merging pull requests unless required GitHub Actions checks pass.
- Automate staging deployments on commits or merges to `main` without manual steps.
- Minimize security blast radius by prohibiting `staging`/`prod` database access and SSH access to deploy/production hosts from CI runners.
- Avoid storing high-privilege SSH keys or database credentials in CI secrets.

## Considered Options

- **Protected `main` + Automated `main` CD Without Runner SSH or DB Access** (require passing GitHub Actions PR checks before merging to `main`, trigger CD on `main` updates, and keep CI runners free of SSH keys and `staging`/`prod` DB credentials)
- **Protected `main` + Manual Staging Deploys With Runner SSH/DB Access** (enforce PR checks on `main`, trigger staging deploys manually, and allow CI/automation to hold SSH or DB access)
- **Unprotected `main` + Direct Runner SSH Deploys** (allow direct pushes or unguarded PR merges to `main` and deploy via SSH from GitHub Actions)

## Decision Outcome

Chosen option: "**Protected `main` + Automated `main` CD Without Runner SSH or DB Access**", because it keeps `main` healthy via required PR checks, automates staging deployments on `main` updates without manual steps, and prevents credential sprawl and blast-radius expansion by keeping SSH and `staging`/`prod` database access out of CI runners.

### Consequences

- **Good, because** `main` stays green by blocking PRs with failing required GitHub Actions checks.
- **Good, because** staging deployments run automatically on commits and merges to `main`, removing manual release steps.
- **Good, because** CI runners cannot access `staging` or `prod` databases or SSH into deploy/production hosts, reducing blast radius and eliminating those sensitive credentials from CI.
- **Neutral, because** deployment mechanisms, database migrations, and production promotion workflows must operate outside direct CI runner SSH/DB sessions.
- **Bad, because** workflows that previously relied on ad-hoc SSH commands or direct CI database access must use alternative deployment and migration patterns, which adds initial setup effort.

### Confirmation

- Verify in repository branch protection / ruleset settings that `main` requires passing GitHub Actions status checks prior to merge.
- Trigger a test commit or PR merge to `main` and confirm the CD workflow runs automatically for staging.
- Audit GitHub Actions workflows, repository/environment secrets, and target host/database access policies to confirm CI runners have no SSH keys for deploy/production hosts and no credentials for `staging` or `prod` databases.

## Pros and Cons of the Options

### Protected `main` + Automated `main` CD Without Runner SSH or DB Access

- **Good, because** prevents broken PRs from reaching `main`, automates staging deploys on `main`, and keeps SSH and `staging`/`prod` DB access out of CI.
- **Bad, because** requires designing non-SSH deployment and safe database migration flows instead of running direct commands from CI.

### Protected `main` + Manual Staging Deploys With Runner SSH/DB Access

- **Good, because** protects `main` with required checks and gives operators explicit control over when staging deploys.
- **Bad, because** manual staging deploys slow feedback loops, and storing SSH or `staging`/`prod` DB credentials in CI increases security risk.

### Unprotected `main` + Direct Runner SSH Deploys

- **Good, because** requires minimal upfront repository and workflow configuration.
- **Bad, because** allows broken code onto `main` and exposes deploy/production hosts and environments to higher blast radius via runner SSH access.
