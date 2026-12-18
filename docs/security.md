# Security and trust boundaries

Nginx serves the browser and is the only host entry point in the local
Compose stack. The API replicas share one private MongoDB replica set and
one private Redis instance. The monitoring overlay scrapes the replicas
from inside Compose.

```mermaid
flowchart LR
    browser["React browser"] <-->|OIDC authorization| google["Google"]
    browser <-->|HTTP and WebSocket| nginx["Nginx"]
    nginx <--> api["Three API replicas"]
    api <-->|OIDC token verification| google
    subgraph data["Private data network"]
        mongo["MongoDB<br/>Users, sessions, chats and receipts"]
        redis["Redis<br/>Guest rooms, presence, limits and fan-out"]
    end
    api <--> mongo
    api <--> redis
    prometheus["Internal Prometheus"] --> api
    grafana["Loopback Grafana"] --> prometheus
```

The Mumbai deployment uses an Elastic IP and admits public TCP 443 to Nginx.
DNS-01 validates the certificate without opening TCP 80. Loopback SSH
requires the owner's key and an authenticated Systems Manager session.
Atlas accepts the host's exact IPv4 and Redis stays on the internal Docker
network. GitHub's release roles can publish signed images or invoke the
fixed deploy and rollback commands. [AWS topology](../infra/aws/demo-host.md#longer-running-deployment-on-the-free-plan)

## STRIDE threat model

| Threat | Protected boundary | Implemented controls and residual risk |
| --- | --- | --- |
| Spoofing | External identity, app sessions, and socket handshakes | The Google authorization code flow uses PKCE, a state-bound transaction cookie, a nonce, and validated ID token claims. The app checks WebSocket Origin and verifies the token for the requested namespace. A stolen live bearer token can carry that session's permissions until expiry. |
| Tampering | Messages, receipts, client input, and released artifacts | The API validates input and authorizes membership before writes. MongoDB commits persistent messages and sequence allocation together. Retries reuse the client message ID. CI audits dependencies, scans source and images, and records an SBOM. |
| Repudiation | Operator investigation and persisted records | HTTP logs contain request IDs and route templates. Authenticated requests can include an internal account ID. Persistent messages have server IDs and sequence numbers. Temporary rooms and guest identities are removed on closure or expiry, which bounds incident reconstruction. |
| Information disclosure | Chat history, tokens, guest data, and private endpoints | History requires membership. A guest credential is bound to one room. Secure cookies hold refresh credentials and browser access tokens stay in memory. Nginx blocks access to readiness and metrics. Operational logs are restricted to operators. Plaintext message data is readable by operators with datastore access. |
| Denial of service | Login, chat, rooms, and shared dependencies | Nginx limits incoming requests and concurrent connections per client IP. Redis coordinates application quotas across replicas. Message input, room capacity, and history are bounded. Readiness reflects datastore health, and the API can drain before a restart. MongoDB, Redis, and Nginx are each single points of failure in the single-host topology. |
| Elevation of privilege | Account and guest namespaces, conversations, and room roles | Account and guest tokens carry different scopes. Socket authorization also checks conversation membership or the room lease for each operation. Only the appropriate owner can manage group membership or use host controls. |

Deploy with HTTPS and inject the Google client secret and app signing key
at runtime. Store backup data and operator credentials separately from
the application image. The Compose quick start binds Nginx and Grafana to
loopback for development.

For local verification, use the [browser and integration checks](../README.md#develop-and-verify)
and inspect the [readiness and alert signals](monitoring.md). The browser
test issuer is simulated. The fixture tests use disposable data stores.

## Message revisions and privacy

The authenticated account must still be a member and must own the message.
The transaction writes to the chat document to serialize membership and
blocking changes with the revision check. The server clock determines
the edit window. A delete keeps the same ID, receipt references and sequence
and replaces the body. A report points to the current record and does not
archive earlier text. Members may already have seen or copied the message.
Existing backups can contain previous text until normal expiration.

Local log collection uses a fixed field allowlist, route templates and
opaque request IDs. Treat the optional verified account ID as sensitive.
Keep Grafana on loopback. Use the private logging overlay only with trusted
local workloads. UDP delivery is best effort and is unsuitable for an audit trail.
