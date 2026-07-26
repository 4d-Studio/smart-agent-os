# LiteLLM for Railway. Railway has no file mounts (compose mounts
# config/litellm.yaml into the container), so this thin image bakes the
# config in. Build it as a repo service with the service variable
# RAILWAY_DOCKERFILE_PATH=railway/litellm.Dockerfile — see docs/DEPLOY.md.
FROM ghcr.io/berriai/litellm:main-v1.83.14-stable
COPY config/litellm.yaml /app/config/litellm.yaml
# --host :: — Railway private networking is IPv6; the default 0.0.0.0 bind
# would make litellm.railway.internal unreachable.
CMD ["--config", "/app/config/litellm.yaml", "--port", "4000", "--host", "::"]
