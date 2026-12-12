# Home-server staging

The staging host polls GHCR for the `latest` image. GitHub Actions only builds and publishes the image; it does not SSH to the host or connect to its database. The host deploys the SHA-tagged image to the inactive slot, waits for `/health`, runs the separate data/seed/index stages, switches the Nginx upstream to the new slot, and verifies `/version` before stopping the old slot. Nginx listens on ports 80 and 443; HTTP is used for ACME challenges and redirected to HTTPS.

## One-time setup

1. Point a DNS name you control at the server's public IP and forward TCP ports 80 and 443 to it. Do not expose PostgreSQL or Valkey ports.
2. Install Docker Engine, the Compose plugin, Nginx, Certbot, `curl`, `openssl`, `systemd`, and `sudo`. After the CD workflow is merged and has published its first image to GHCR, clone the repository.
3. Set `STAGING_DOMAIN` in the server's local `deploy/staging/.env` to the public DNS hostname (copy `.env.example` first if needed). Keep the real hostname in `.env` only; it is ignored by Git. Ensure no other enabled Nginx server block claims that hostname.
4. From the repository root, run:

   ```sh
   sudo ./deploy/staging/setup.sh
   ```

   The script creates `.env` if needed, generates secrets, temporarily configures the HTTP-01 challenge endpoint, obtains a Let's Encrypt certificate, installs the single `deploy/staging/nginx/ng.conf` template as a private server-side Nginx config, and then installs the systemd units and starts staging. The actual hostname is substituted only into local config files, not written to Git. If GHCR is private, it securely prompts for a username and a token with only `read:packages`; Docker stores the login for the deployment account on the server. Never put the token in GitHub Actions.

After a push to `main`, the timer detects the new image within about a minute. Check `sudo journalctl -u notification-gateway-staging-pull.service` and `https://<your-private-hostname>/version`; it should report the deployed SHA. Docker volumes retain PostgreSQL and Valkey data across power outages and container restarts.
