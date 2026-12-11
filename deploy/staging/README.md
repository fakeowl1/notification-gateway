# Home-server staging

The staging host polls GHCR for the `latest` image. GitHub Actions only builds and publishes the image; it does not SSH to the host or connect to its database. The host deploys the SHA-tagged image to the inactive slot, waits for `/health`, runs the separate data/seed/index stages, switches the Nginx upstream to the new slot, and verifies `/version` before stopping the old slot.

## One-time setup

1. Point a DNS record for the staging hostname at the home public IP and forward TCP ports 80 and 443 to this host. Configure a valid HTTPS virtual host on the existing Nginx. Do not expose PostgreSQL or Valkey ports.
2. Install Docker Engine, the Compose plugin, Nginx, `curl`, `openssl`, `systemd`, and `sudo`. After the CD workflow is merged and has published its first image to GHCR, clone the repository at `/opt/notification-gateway`.
3. In the Nginx HTTPS virtual host for the staging hostname, put this inside the `location /` block:

   ```nginx
   include /opt/notification-gateway/deploy/staging/runtime/nginx-upstream.conf;
   ```

4. From the repository root, run:

   ```sh
   sudo ./deploy/staging/setup.sh
   ```

   The script creates `staging-deploy` and `.env` if needed, generates long random secrets, checks the Nginx include/TLS setup, installs the limited sudoers rule and systemd units, starts PostgreSQL/Valkey, performs the initial deployment, and enables the polling timer. It does not install system packages or edit your Nginx virtual host. If GHCR is private, it securely prompts for a username and a token with only `read:packages`; Docker stores the login for the deployment account on the server. Never put the token in GitHub Actions.

After a push to `main`, the timer detects the new image within about a minute. Check `sudo journalctl -u notification-gateway-staging-pull.service` and verify `https://<your-staging-hostname>/version` from outside your home network; it should report the deployed SHA. Docker volumes retain PostgreSQL and Valkey data across power outages and container restarts.
