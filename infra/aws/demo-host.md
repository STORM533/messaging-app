# One-day demo host

The host stack provisions one public IPv4 address, one x86 t3.medium using standard CPU credits, two encrypted 16 GiB gp3 volumes, two dedicated immutable ECR repositories, an instance profile, and a security group. It uses the selected subnet's Internet Gateway. MongoDB and Redis run on the internal Compose network. SSM provides administration. The TLS-enabled Docker Nginx release serves TCP 443.

## Before creating the stack

- Verify the account, `us-east-1` region, approved 24-hour window, and the operator who will delete the stack before expiry. Record the UTC deadline, stack names, repository names, and cleanup reminder outside the host. The approved base estimate is about $1.22 plus registry storage and traffic. Budget alerts can lag actual usage. Verify the milestone's $10/$20/$30 notifications and forecast alert independently and keep the existing $5 account budget intact.
- Select an existing VPC and public subnet in that VPC. Verify the effective route table has an active IPv4 default route to its attached Internet Gateway, VPC DNS works, and the NACL permits HTTPS and its return traffic. The instance needs outbound HTTPS for SSM, ECR, Secrets Manager, CloudFormation, public package and image downloads, and the fixed source repositories. Use a dedicated, previously unused pair of ECR names. The stack owns and empties both on deletion.
- Confirm the public main branch contains the reviewed template, bootstrap, Compose and TLS release files at the exact 40-character commit. Supply a current **standard Amazon Linux 2023 x86_64** AMI published by Amazon, with a Nitro-compatible root disk no larger than 16 GiB. Record the AMI ID, owner and release name. Confirm the account can launch t3.medium and its regional EBS default encryption key is the AWS-managed EBS key. Review the selected Docker Compose release and the official checksum for its `docker-compose-linux-x86_64` asset. The default version is 5.8.1. An alternate version requires compatible `!reset` and service inheritance behavior.
- Supply the ARN of a **pre-created** same-account Secrets Manager secret in this region, encrypted with the AWS-managed Secrets Manager key. Use a JSON object with a freshly generated canonical base64url `APP_JWT_KEY` encoding 32 bytes without padding. Optional `APP_ORIGIN` must match the public HTTPS origin. In DNS mode this is `https://<PublicHostname>`. In guest-only IPv4 mode leave both `PublicHostname` and `APP_ORIGIN` unset and omit all Google fields. Bootstrap obtains the numeric address from IMDSv2. To enable Google sign-in, set all three of `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_CALLBACK_URL`. Register the exact HTTPS callback ending in `/auth/callback`. Values must be nonempty printable ASCII suitable for a literal Compose env-file field, excluding single quotes and backslashes. Keep values out of command arguments, template parameters, source, logs, issue trackers and CI.
- Prepare the TLS certificate and private-key delivery for the approved hostname or the instance’s numeric public IP. Set `AllowHttpChallenge=true` only during a required HTTP-01 challenge. Revert the parameter to `false` immediately afterward. Inbound 80 is disabled by default. The IP is automatically assigned for this host's lifetime.

## Outbound access for the demo

The host security group allows outbound IPv4 TCP 443. SSM, the package and container registries, GitHub release assets and the ACME issuer use public endpoints whose destination addresses can change. The group enforces a port restriction. A compromised process could still send data to an unapproved destination on that port. For this 24-hour host, the Trivy exception for `AVD-AWS-0104` applies only to that egress entry and expires on 2026-12-13. Teardown removes the group at the end of the demo. Reassess the destination policy before any further use. A longer-lived deployment could route outbound traffic through a hostname-filtering proxy or use mirrored artifacts and private service endpoints, which would require a separate infrastructure and cost decision.

Both immutable ECR repositories request basic image scanning on push. Verify the regional registry still uses BASIC scanning before creating the stack. The CloudFormation instance declares encryption and deletion on termination for both its root and MongoDB volumes.

## Create and verify

Create a local **parameter file** with CloudFormation's `ParameterKey` / `ParameterValue` entries for `BudgetConfirmation`, `VpcId`, `PublicSubnetId`, `AmiId`, `ReviewedMainSha`, `ComposeVersion`, `ComposeBinarySha256`, `ExpiresAtUtc`, `RuntimeSecretArn`, and `PublicHostname`. Confirm the absolute deadline is both in the future and within 24 hours of launch. For the budget parameter use `owner-verified-24h-budget-and-cleanup`. Set `STACK` to a dedicated stack name and `PARAMETERS_FILE` to the local file path. Run from the reviewed checkout.

```sh
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1 AWS_PAGER=''
aws sts get-caller-identity
aws cloudformation create-stack --stack-name "$STACK" \
  --template-body file://infra/aws/demo-host.yml \
  --parameters "file://$PARAMETERS_FILE" --capabilities CAPABILITY_IAM \
  --tags Key=project,Value=messaging-app Key=environment,Value=demo
aws cloudformation wait stack-create-complete --stack-name "$STACK"
aws cloudformation describe-stacks --stack-name "$STACK" \
  --query 'Stacks[0].Outputs' --output table
```

Keep normal stack rollback enabled. Successful creation requires the host's readiness signal. Bootstrap installs the absolute shutdown deadline before fetching the reviewed commit. It identifies the data EBS by its EC2 device mapping, exact size and filesystem signature, formats only an entirely zero-filled disk, verifies its mounted UUID, and makes the Docker daemon require the mount. It starts the pinned MongoDB and Redis containers and waits for a writable replica-set primary. This step runs before the first API or Nginx image exists.

Capture `HostInstanceId`, `PublicIPv4`, and both ECR outputs. Verify the managed instance shows `Online` in Systems Manager. Within an authorized admin session, inspect `systemctl list-timers messaging-expiry.timer`, `findmnt /srv/messaging-data`, the metadata and modes returned by `stat /etc/messaging-app/runtime.env`, and `docker ps`. The runtime file and root Docker credential-helper configuration belong to root. Keep runtime values out of session transcripts.

Configure the release stack and CI with the exact host ID and both repository names. For DNS mode, provision the approved hostname. For IP-only mode, use the assigned public IPv4 and a trusted certificate with an IP subject alternative name. Stage the matching TLS chain and key under the root-controlled `/etc/messaging-app/tls/live`, readable by Nginx's runtime UID/GID 101. Follow the TLS and signed-release procedures before routing public traffic. The SSM rollout exports `ROLLOUT_ENV_FILE=/etc/messaging-app/runtime.env` and `ROLLOUT_TLS_DIRECTORY=/etc/messaging-app/tls/live`. Verify public HTTPS, socket round trips, and operator rollback on the actual host to claim a live demonstration.

## Cleanup

1. Withdraw the demo DNS and deployment triggers. Save the non-secret evidence, including the two EBS volume IDs, instance ID, ECR names and budget status. Remove the separate release-access stack first so it can no longer deploy.
2. Before the recorded deadline, delete the host stack and wait for successful deletion. Deletion destroys both demo volumes and empties both repositories. Confirm that only demo data needs disposal before executing this command.

   ```sh
   aws cloudformation delete-stack --stack-name "$STACK"
   aws cloudformation wait stack-delete-complete --stack-name "$STACK"
   ```

3. Verify the instance terminated, both recorded volume IDs were deleted, the public IPv4 was released, and the two dedicated repositories and demo IAM resources were removed. Resolve any `DELETE_FAILED` resources immediately. Revoke demo Google configuration as appropriate, remove staged certificate material and workflow bindings, and retire the pre-created secret through its owner's retention procedure.
4. Check billing afterward for delayed usage and record final cost. The instance's systemd timer requests termination at the absolute expiry. Stack cleanup still requires the operator if the OS fails, the instance was stopped, or the timer ran before cleanup. A stopped instance can continue incurring storage charges.
