# One-day demo host

The AWS demo runs the three API replicas, Nginx and private Redis on one public IPv4 EC2 c7i-flex.large instance (x86, 2 vCPUs, 4 GiB) in Asia Pacific (Mumbai), `ap-south-1`. MongoDB Atlas stores persistent application data. CloudFormation provisions one encrypted 16 GiB gp3 root volume, two dedicated immutable ECR repositories, an instance profile and a security group. SSM provides administration. Nginx serves HTTPS and WSS on TCP 443.

## Before creating the stack

- Confirm the account is on the active Free plan. At launch, check that c7i-flex.large is Free Tier eligible in Mumbai and offered in the selected subnet’s availability zone. If either check fails, pause for an owner decision. Review the current estimate for compute, the root volume, public IPv4, ECR, Secrets Manager, Atlas tier and traffic. Confirm the approved 24-hour window, the milestone's $10/$20/$30 notifications and the forecast alert. Keep the existing $5 account budget intact. Record the deadline, names and operator responsible for teardown outside the host.
- Select an existing Mumbai VPC and a public subnet in that VPC. Verify the IPv4 Internet Gateway route, VPC DNS resolution, and NACL rules for HTTPS, the Atlas service port and return traffic. Confirm the public main branch contains the reviewed deployment files at the exact 40-character commit. Verify a Mumbai standard Amazon Linux 2023 x86_64 Nitro-compatible AMI published by Amazon, its root disk size (at most 16 GiB) and the regional AWS-managed EBS encryption key. Verify the official checksum of the selected docker-compose-linux-x86_64 release. The default is 5.8.1.
- Use two previously unused ECR names and check the regional registry uses BASIC scanning. Both repositories request scan-on-push. Stack deletion empties them.
- Prepare the approved AWS-hosted Atlas cluster in a dedicated demo project. Give a dedicated database user the readWrite role on the application database only. In the Atlas driver's SRV connection string, percent-encode credential characters outside letters, digits and `._~-`, and include the database name after the hostname (for example, `/messaging_app`). Use the Atlas-issued `.mongodb.net` hostname. The renderer accepts the default SRV TLS settings and the options `tls=true`, `retryWrites=true`, `w=majority`, `authSource=admin` and an `appName` containing letters, numbers, periods, underscores, hyphens and URL-encoded spaces.
- Use a same-account, pre-created Mumbai Secrets Manager JSON secret encrypted with the AWS-managed Secrets Manager key. Set `MONGODB_URI` to the complete authenticated Atlas SRV URI and `APP_JWT_KEY` to a newly generated canonical base64url encoding of 32 bytes without padding. Use a secret editor or a private file outside the checkout with mode 0600. Keep values out of shell arguments, templates, logs, prompts, CI and source. Bootstrap receives only the secret ARN, pipes AWSCURRENT to the renderer and installs its output as the root-only runtime file.
- For a guest-only IPv4 release, omit `PublicHostname`, `APP_ORIGIN`, and all Google fields. Bootstrap obtains the public address from IMDSv2. For a DNS release, optional `APP_ORIGIN` must exactly match `https://<PublicHostname>`. To enable sign-in, supply `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_CALLBACK_URL` together and register that origin's `/auth/callback` URL. All supplied runtime fields must be printable ASCII, excluding single quotes and backslashes.
- Prepare trusted certificate delivery for the approved name or the numeric IPv4. For an HTTP-01 challenge, briefly set `AllowHttpChallenge=true`, serve the challenge through Nginx alone on TCP 80, then remove the temporary listener and restore the parameter to `false` immediately after issuance. Verify only TCP 443 remains publicly accessible.

Set the region in the operator shell before all regional checks, stack operations and cleanup. Set `SUBNET_ID` to the chosen Mumbai subnet. Check that the subnet belongs to the intended VPC, the instance type appears in the Free Tier results and its offerings include the subnet’s availability zone.

```sh
export AWS_REGION=ap-south-1 AWS_DEFAULT_REGION=ap-south-1 AWS_PAGER=''
aws sts get-caller-identity
aws ec2 describe-subnets --subnet-ids "$SUBNET_ID" \
  --query 'Subnets[0].[VpcId,AvailabilityZone]' --output text
aws ec2 describe-instance-types --instance-types c7i-flex.large \
  --filters Name=free-tier-eligible,Values=true --query 'InstanceTypes[].InstanceType' --output text
aws ec2 describe-instance-type-offerings --location-type availability-zone \
  --filters Name=instance-type,Values=c7i-flex.large --query 'InstanceTypeOfferings[].Location' --output text
```

## Verify Atlas egress

Resolve the cluster hostname copied from Atlas. Supply the hostname alone in `ATLAS_HOST`. Look up each SRV target's A records, following CNAMEs to their IPv4 addresses.

```sh
dig +short SRV "_mongodb._tcp.${ATLAS_HOST}"
# Repeat for each target from the SRV answers.
dig +short A "$SRV_TARGET"
```

Verify the complete set belongs to the selected cluster. Set `AtlasPort` to the common TCP port in the SRV answers and `AtlasNodeCidr1`, `AtlasNodeCidr2` and `AtlasNodeCidr3` to the distinct destination IPv4 /32s. Leave unused optional entries blank. This template covers up to three distinct IPv4s with one service port above 1023. If the answers exceed that shape, review the template before launch. Recheck DNS before rollout and after a connection failure. If Atlas rotates a destination, update the affected rule and remove the stale address. The instance also needs VPC DNS access for SRV, TXT and A lookups.

Outbound TCP 443 reaches SSM, Secrets Manager, CloudFormation, ECR, package registries, GitHub and the ACME issuer. Their changing public addresses allow other HTTPS destinations on this port. The Trivy exception for AVD-AWS-0104 covers this single HTTPS rule through 2027-03-08. Atlas traffic uses the separately pinned /32 rules.

## Create and verify

Create a local parameter file using CloudFormation's `ParameterKey` and `ParameterValue` entries. Supply `BudgetConfirmation=owner-verified-24h-budget-and-cleanup`, `VpcId`, `PublicSubnetId`, `AmiId`, `ReviewedMainSha`, `ComposeVersion`, `ComposeBinarySha256`, `ExpiresAtUtc`, `RuntimeSecretArn`, `AtlasPort` and the verified Atlas destination CIDRs. The absolute UTC deadline must be in the future and within 24 hours of launch. Set `PublicHostname` for DNS mode. Set `STACK` and `PARAMETERS_FILE` locally and run from the reviewed checkout.

```sh
aws cloudformation create-stack --stack-name "$STACK" \
  --template-body file://infra/aws/demo-host.yml \
  --parameters "file://$PARAMETERS_FILE" --capabilities CAPABILITY_IAM \
  --tags Key=project,Value=messaging-app Key=environment,Value=demo
aws cloudformation wait stack-create-complete --stack-name "$STACK"
aws cloudformation describe-stacks --stack-name "$STACK" \
  --query 'Stacks[0].Outputs' --output table
```

Keep normal stack rollback enabled. Bootstrap installs the expiry timer, verifies and installs the reviewed release and runtime configuration, starts Redis on the internal Compose network and waits for its health check. CloudFormation can then return the assigned public IPv4 for Atlas access configuration.

If host creation fails, run the following read-only command with the stack ID (available even after rollback). A host-reported FAILURE includes a bounded phase such as `bootstrap-source-fetch`, `bootstrap-compose-checksum`, `bootstrap-runtime-fetch`, `bootstrap-runtime-render`, `bootstrap-redis-pull` or `bootstrap-redis-health`. The labels identify stages without including command lines or runtime values. A signal timeout means CloudFormation received no completion signal.

```sh
aws cloudformation describe-stack-events --stack-name "$STACK_ID" \
  --query "StackEvents[?LogicalResourceId=='Host'].[Timestamp,ResourceStatus,ResourceStatusReason]" \
  --output table
```

1. Capture `HostInstanceId`, `PublicIPv4` and the ECR outputs. In the dedicated Atlas project's IP Access List, allow only that exact public IPv4 /32 with a temporary entry expiring within the demo window. Verify it is active before deploying. Recheck the address and expiry if the host is replaced.
2. Verify SSM shows the host online. Bootstrap activates SSM before masking SSH service and socket activation, and checks that TCP 22 has no listening socket. In an authorized SSM session, verify `systemctl is-enabled sshd.service` reports `masked` and `ss -H -ltn 'sport = :22'` returns no rows. Inspect `systemctl list-timers messaging-expiry.timer`, `stat /etc/messaging-app/runtime.env` and `docker ps`. Root owns the runtime file and ECR credential-helper configuration. Keep runtime values out of session transcripts.
3. Create the release-access stack in `ap-south-1` with the new host ID and repository names. Set `AWS_REGION=ap-south-1` in each GitHub release environment (`production-publish`, `production-deploy`, and `production-rollback`). Bind each environment to its matching role from the new stack and update the deploy and rollback environments with their respective regional SSM document, version and host ID. For DNS mode, point the approved hostname at the instance. For guest-only IPv4, obtain a trusted certificate with that IP subject alternative name. Stage the chain and key under root-controlled `/etc/messaging-app/tls/live`, readable by Nginx UID/GID 101.
4. Follow the signed release procedure. The fixed SSM documents select the Atlas Compose overlay and the host's runtime and TLS paths for both deploy and rollback. Each API slot must pass its direct readiness check (Atlas and Redis) and the release's WSS gate. Verify public HTTPS, guest message exchange and operator rollback on the host.

## DuckDNS and hosted Google sign-in

Choose a dedicated DuckDNS hostname and set `PublicHostname` to the full
name. Keep the account token in an owner-only operator file. Use the
DuckDNS HTTPS API to point the hostname at the stack's `PublicIPv4`.
Confirm the exact A record before requesting the certificate. An
IPv4-only host should have no AAAA record. For HTTP-01, close the
temporary Nginx challenge listener and restore `AllowHttpChallenge=false`
after issuance. Verify the trusted certificate by hostname.

Use a separate Google OAuth **Web application** client with the exact
`https://<hostname>/auth/callback` URI and provide its three fields through
the runtime secret. Use an **External** audience when Google accounts
outside your organization should be able to sign in. The app requests
`openid email profile`. Google exempts these basic identity scopes from
the Testing user allowlist. Use two separate accounts to verify the
hosted login and persistent chat before switching the live project to
**In production**. Follow Google's domain and branding prompts for that
project. Keep login credentials, browser cookies and OAuth redirect
parameters out of recordings and logs.

For the end-to-end check, sign in from two isolated browser sessions,
send one message, and reload the recipient view to confirm it comes
back from history. Keep the browser recording on the application
screens after sign-in. [DuckDNS update API](https://www.duckdns.org/spec.jsp)
· [Google audience and publishing rules](https://support.google.com/cloud/answer/15549945)
· [Google Web OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)

## Cleanup

1. Withdraw demo DNS and deployment triggers. Save the instance and root volume IDs, public IPv4, repository names and budget status. Remove the separate release-access stack first.
2. Before the deadline, verify the dedicated repository contents can be destroyed, then delete the host stack. This releases the instance and deletes its root volume and both repositories.

   ```sh
   aws cloudformation delete-stack --stack-name "$STACK"
   aws cloudformation wait stack-delete-complete --stack-name "$STACK"
   ```

3. Clear the dedicated DuckDNS address if it still points at the demo instance. Verify termination, root volume deletion, IPv4 release, and removal of dedicated ECR and IAM resources. Resolve any DELETE_FAILED resources. Remove the Atlas IP Access List entry and revoke the demo database user. Atlas data survives stack deletion. Apply the owner's retention or disposal decision to the demo database and cluster. Retire the runtime secret, Google configuration, certificates and workflow bindings through their owners' procedures.
4. Check delayed billing and record final cost. The systemd timer requests instance termination at expiry. The operator remains responsible for stack and Atlas cleanup if the timer runs or the host is stopped.

## Longer-running deployment on the Free plan

Use the same Mumbai template with `BudgetConfirmation=owner-verified-free-plan-deadline` after the owner approves the deployment. Verify the Free plan is active, read its expiration and remaining credits, and compare them to expected use. Choose `ExpiresAtUtc` no later than 90 days from launch and early enough to complete cleanup before the account plan ends. Keep periodic credit and certificate-expiration checks on the operator's calendar. The host automatically requests termination at the chosen deadline. Its stack, public IP, runtime secret, registry and access bindings still need operator cleanup. [AWS Free plan terms](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html)

Set `PublicHostname` and keep `AllowHttpChallenge=false`. CloudFormation associates one Elastic IP after bootstrap. Confirm the instance and the stack output show the same IPv4 before setting DNS or the exact Atlas `/32`. Use an Atlas entry named for this deployment and arrange its removal before releasing the address. Issue the certificate via DNS-01 from a trusted operator machine. Keep the DNS token on that machine. Verify the certificate covers the hostname and lasts through the rollout window, or plan to renew it before expiry. TCP 443 is the only public listener. [DuckDNS TXT API](https://www.duckdns.org/spec.jsp) · [Let's Encrypt challenge types](https://letsencrypt.org/docs/challenge-types/) · [Atlas IP access list](https://www.mongodb.com/docs/atlas/security/ip-access-list/)

Set `OwnerSshPublicKey` to the `ssh-rsa` type and key data from the owner's public key file. Keep the private PEM on the owner's workstation. Bootstrap binds key-only SSH to `127.0.0.1:22` and disables password, root and SSH forwarding. Obtain the host fingerprint through an authorized SSM session, then verify it on first SSH connection. The operator needs the AWS CLI, Session Manager plugin and permission scoped to the instance and `AWS-StartSSHSession` document.

```sh
ssh -i "$OWNER_SSH_PEM" -o IdentitiesOnly=yes \
  -o 'ProxyCommand=aws ssm start-session --region ap-south-1 --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p' \
  "ec2-user@$INSTANCE_ID"
```

Verify public TCP 22 and 80 are closed, then verify Google sign-in, chat, guest WSS and the private metrics feeds. Use the [monitoring runbook](../../docs/monitoring.md) for the owner-side dashboard. A standard SSM session remains available separately for administration. [AWS SSH over Session Manager](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-getting-started-enable-ssh-connections.html)
