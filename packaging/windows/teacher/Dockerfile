FROM debian:trixie-slim@sha256:353279db7fe205451ab3aaf24621c31ce51c344b72fc8a1e9e8003dc03833747
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 wixl=0.106+repack-1 msitools=0.106+repack-1 nsis=3.11-1 7zip faketime && rm -rf /var/lib/apt/lists/*
ENV TZ=UTC LC_ALL=C SOURCE_DATE_EPOCH=1704067200
