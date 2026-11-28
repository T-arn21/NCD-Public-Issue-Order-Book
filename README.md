# NCD Public Issue Order Book

A TypeScript and Fastify JSON API that allocates public NCD units through PostgreSQL transactions. The order book enforces category quotas, issue-wide series caps, PAN limits, idempotency, and first-come-first-served sequence numbers in commit order.

## Public deployment

The API is hosted on an Oracle Always Free E2.1 Micro. Public endpoints require no key for [liveness](https://130.210.36.55/healthz), [database readiness](https://130.210.36.55/readyz), [metrics](https://130.210.36.55/metrics), and the [closed public benchmark issue](https://130.210.36.55/issues/4cd488a3-2129-47a4-8b29-aa41a42d158f). The project owner shares the admin key privately.

The Micro runs the compiled API and PostgreSQL under systemd with Caddy for HTTPS. Docker Compose builds the same API and applies the same database migrations for local verification.

## Start locally

With Docker Engine and Compose installed, a clean checkout starts with:

```sh
docker compose up --build
```

The API listens on `http://127.0.0.1:3000`. The local development admin key is `local-admin-key-change-before-deploy`. Use `.env.example` to see configurable settings. PostgreSQL data is held in a named volume.

```sh
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz
docker compose exec -T api node --test 'dist/test/*.test.js'
```

## API

| Method and path | Access | Purpose |
|---|---|---|
| `POST /clients` | Admin | Register a client code, PAN and category. |
| `POST /auth/token` | Admin | Return a one-hour signed investor bearer token. |
| `POST /issues` | Admin | Create an open issue with category quotas and series caps. |
| `POST /issues/{id}/applications` | Investor | Apply with an `Idempotency-Key` header. |
| `POST /applications/{id}/withdraw` | Investor | Withdraw an owned application while its issue is open. |
| `POST /issues/{id}/close` | Admin | Close the issue and stop new allocations and withdrawals. |
| `GET /issues/{id}` | Public | Read balances for every category and series. |
| `GET /healthz`, `GET /readyz`, `GET /metrics` | Public | Process health, database readiness, and Prometheus exposition. |

Admin calls take `X-Admin-Key`. Investor calls take `Authorization: Bearer <token>`. All responses include `X-Request-Id`.
Send `Content-Length: 0` on the close and withdraw requests, which have no payload.

```sh
BASE_URL=http://127.0.0.1:3000
ADMIN_KEY=local-admin-key-change-before-deploy

curl -fsS "$BASE_URL/clients" -H "X-Admin-Key: $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"client_code":"AC10023","pan":"ABCDE1234F","category":"IV"}'
curl -fsS "$BASE_URL/auth/token" -H "X-Admin-Key: $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"client_code":"AC10023"}'
curl -fsS "$BASE_URL/issues" -H "X-Admin-Key: $ADMIN_KEY" -H 'Content-Type: application/json' -d '{
  "name":"SHFL-NCD-2026-T1","face_value_paise":100000,"min_units":10,
  "series":[
    {"code":"S1","tenor_months":24,"coupon_bps":910,"frequency":"annual","cap_units":15000},
    {"code":"S2","tenor_months":36,"coupon_bps":935,"frequency":"monthly","cap_units":20000},
    {"code":"S3","tenor_months":60,"coupon_bps":975,"frequency":"annual","cap_units":25000}
  ],
  "categories":[
    {"code":"I","quota_units":5000},{"code":"II","quota_units":5000},
    {"code":"III","quota_units":20000},{"code":"IV","quota_units":20000,"per_pan_limit_paise":100000000}
  ]
}'
# Set ISSUE_ID and TOKEN from the responses above.
curl -fsS "$BASE_URL/issues/$ISSUE_ID/applications" -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: order-1' -H 'Content-Type: application/json' \
  -d '{"lines":[{"series":"S1","units":20},{"series":"S2","units":30}]}'
```

Allocation is all-or-nothing. A Retail PAN's allowance includes all client codes and accepted Retail units across open issues. The lowest configured cap across the target issue and open issues where the PAN holds Retail units applies. Closing an issue excludes its holdings from that pool, while its accepted allocation remains visible.

New acceptances return HTTP 201. A matching accepted replay returns HTTP 200 and `Idempotent-Replay: true`. A matching decline replay returns its original HTTP 409 body and the same replay header. The request fingerprint uses the issue ID and the normalized lines in their submitted order. Identity fields in the body are ignored. A fresh key starts a new decision.

| HTTP status | Behavior |
|---|---|
| 401 | Missing or invalid credentials |
| 404 | Unknown issue, client or application, or a withdrawal attempted by a non-owner |
| 409 | `category_exhausted`, `series_exhausted` with the series code, `pan_limit_exceeded`, `idempotency_conflict`, or `issue_closed`. Repeated withdrawal while open returns `already_withdrawn`. |
| 422 | Invalid input, including duplicate or unknown series, total below minimum, or a missing idempotency key |
| 503 | Database or schema unavailable for readiness, or a transient database connection failure |

## Run the opening burst

The Compose variant uses the local development key from the API container.

```sh
docker compose exec -T api node dist/scripts/burst.js http://127.0.0.1:3000
```

For a public deployment, use Node.js 22, run `npm ci && npm run build`, and supply `ADMIN_KEY` through your environment. Then run:

```sh
npm run burst -- "https://$NCD_PUBLIC_IP"
```

The default run seeds 25,000 synthetic clients and sends 20,000 attempts. It polls issue state, mixes shared PANs and reversed series orders, sends about 10% same-key retries, and starts close after 70% of client requests have settled. It prints peak in-flight requests, outcomes, p50/p99, errors, and final balances, then exits nonzero on reconciliation or protocol failure. `BURST_CLIENTS` and `BURST_ATTEMPTS` allow a smaller smoke run. TLS defaults to HTTP/2. Set `NCD_BURST_HTTP1=1` for an HTTPS server configured for HTTP/1.1.

`/metrics` returns durable business counts and gauges from a database snapshot and a process-local latency histogram by route and status. Each replay appears once under `idempotent_replay`. HTTP 409 counts in the burst output include cached declines. Use `docker compose logs -f api` for JSON application outcomes and request IDs.

## Deploy to Oracle Always Free

Use an Always Free Ampere A1 VM with a public IPv4 address and Ubuntu. Permit inbound TCP 80 and 443, and restrict SSH to the administrative source. Install Docker Engine with its Compose plugin and Certbot 5.4 or later with an automatic renewal timer. [Oracle Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) · [Docker on Ubuntu](https://docs.docker.com/engine/install/ubuntu/) · [Let's Encrypt IP certificates](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)

Clone this repository on the VM. From the checkout, set `NCD_PUBLIC_IP` to the VM's public address and `ACME_EMAIL` to the operator's email. Create fresh production secrets once. Keep the PAN secret with the database so existing client associations survive restarts.

```sh
(
  set -C
  umask 077
  {
    printf 'NCD_PUBLIC_IP=%s\n' "$NCD_PUBLIC_IP"
    for key in POSTGRES_PASSWORD ADMIN_KEY JWT_SECRET PAN_SECRET; do
      printf '%s=%s\n' "$key" "$(openssl rand -hex 32)"
    done
  } > .env
)
sudo install -d -m 0755 /var/www/acme
sudo docker run --rm -d --name ncd-acme-bootstrap -p 80:80 \
  -v "$PWD/deploy/nginx-bootstrap.conf:/etc/nginx/conf.d/default.conf:ro" \
  -v /var/www/acme:/var/www/acme:ro nginx:stable-alpine
sudo certbot certonly --non-interactive --agree-tos --email "$ACME_EMAIL" \
  --webroot --webroot-path /var/www/acme --preferred-profile shortlived \
  --ip-address "$NCD_PUBLIC_IP" --cert-name ncd-public-ip
sudo docker stop ncd-acme-bootstrap
sudo docker compose -f compose.yaml -f compose.oci.yaml up -d --build
sudo install -d /etc/letsencrypt/renewal-hooks/deploy
sudo ln -s "$PWD/deploy/renew-tls.sh" /etc/letsencrypt/renewal-hooks/deploy/ncd-reload
sudo certbot renew --dry-run
```

From a separate machine, check both health endpoints over HTTPS and run the full burst. On the VM, follow `sudo docker compose -f compose.yaml -f compose.oci.yaml logs -f api` during the burst for the application log recording. The admin key is handed off privately. See [WRITEUP.md](WRITEUP.md) for the transaction design and verified local results.
