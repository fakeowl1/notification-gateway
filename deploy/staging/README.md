# Home-server staging

The staging host polls GHCR for the `latest` image. GitHub Actions only builds and publishes the image; it does not SSH to the host or connect to its database. The host deploys the SHA-tagged image to the inactive slot, waits for `/health`, runs the separate data/seed/index stages, switches the Nginx upstream to the new slot, and verifies `/version` before stopping the old slot.

## One-time setup

1. Point a DNS record for the private staging hostname at the home public IP and forward TCP ports 80 and 443 to this host. Configure HTTPS on the existing Nginx virtual host. Do not expose PostgreSQL or Valkey ports.
2. Install Docker Engine, the Compose plugin, `curl`, and `systemd`. Clone the repository at `/opt/notification-gateway`; create the `staging-deploy` user and add it to the `docker` group. Make that user the owner of the clone.
3. In `deploy/staging`, copy `.env.example` to `.env` and `runtime/nginx-upstream.conf.example` to `runtime/nginx-upstream.conf`. Set `STAGING_DOMAIN` privately and use long hex-only values for `POSTGRES_PASSWORD` and `SERVICE_BEARER_TOKEN`. Set `.env` ownership to `staging-deploy` and run `chmod 600 .env`. Never commit or send `.env`.
4. In the Nginx HTTPS virtual host for the staging hostname, put this inside the `location /` block:

   ```nginx
   include /opt/notification-gateway/deploy/staging/runtime/nginx-upstream.conf;
   ```

   Allow the `staging-deploy` user to run only `nginx -t` and `systemctl reload nginx` without a password using a narrowly scoped sudoers entry. Substitute the executable paths returned by `command -v nginx` and `command -v systemctl`:

   ```sudoers
   staging-deploy ALL=(root) NOPASSWD: /usr/sbin/nginx -t, /usr/bin/systemctl reload nginx
   ```

   The upstream fragment is changed by the deployment script; Nginx is tested before each graceful reload.
5. If the GHCR package is private, authenticate Docker on the server with a token that has only `read:packages`; do not put that token in GitHub Actions. Alternatively, make the staging package public.
6. From `deploy/staging`, start the persistent dependencies:

   ```sh
   docker compose up -d postgres valkey
   ```

7. Install the systemd service and timer files from `systemd/` into `/etc/systemd/system/`. If the repository is not at `/opt/notification-gateway`, update the paths in the service file. Then enable polling:

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now notification-gateway-staging-pull.timer
   ```

After a push to `main`, the timer detects the new image within about a minute. Check `sudo journalctl -u notification-gateway-staging-pull.service` and verify `https://<your-private-hostname>/version` reports the deployed SHA. Docker volumes retain PostgreSQL and Valkey data across power outages and container restarts.
