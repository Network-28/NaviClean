- **Safe stops and updates:** when the container stops, NaviClean finishes the file it's moving or retagging, records what an Organize apply has done so far, and then exits. Run Apply again to finish the rest. Give the container 30 seconds to stop: `stop_grace_period: 30s` in Compose, or `--stop-timeout=30` under **Extra Parameters** on Unraid. Interrupted downloads resume after the restart.
- **Daily backups:** the database and settings are copied to `/data/backups/` once a day, keeping the last 7 (`NAVICLEAN_BACKUP_KEEP` changes the number, `0` turns it off). **Settings → Library & scans → Backups** shows the newest one and has **Back up now**. The README's Backups section explains restoring.
- **Faster Organize on large libraries:** responses are compressed, so the Organize plan for a 30,000-track library is about 4 MB instead of 90 MB.
- **Health check and security headers:** Docker and Unraid now show the container as unhealthy if the web server stops answering, and the web UI sends standard browser security headers.
- **Confirm automatic matches:** a track matched by fingerprint shows a **Confirm** button on its suggested release, so tracks no longer get stuck in Identity review with nothing to click.
- **Leftover temp files ignored:** temporary files left by an interrupted retag are no longer picked up by scans, and stale ones are moved to the recycle bin.
- **Downloads:** yt-dlp is now a fixed version in each image, so the same release always downloads the same way.

**Update:** on Unraid, Docker tab → NaviClean → **Force update**. With Compose: `docker compose pull && docker compose up -d`. Image: `ghcr.io/network-28/naviclean:v0.7.4` (also `:latest`).
