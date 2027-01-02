FROM public.ecr.aws/docker/library/rust:1.96.1-slim-trixie@sha256:31ee7fc65186be7e0e0ccb3f2ca305f14e4739e7642a1ae65753aa5d7b874523 AS rust-toolchain

FROM public.ecr.aws/docker/library/postgres:17-trixie@sha256:2c8b5bd9fc09bfde001dd6a6f7cd19294a20be098d555b64c945a1de8a233a49 AS postgres-runtime
ENV PATH="/usr/lib/postgresql/17/bin:${PATH}"

FROM postgres-runtime AS build
ENV RUSTUP_HOME=/usr/local/rustup \
    RUSTUP_TOOLCHAIN=1.96.1 \
    CARGO_HOME=/tmp/tokencraft-cargo \
    CARGO_TARGET_DIR=/tmp/tokencraft-target
COPY --from=rust-toolchain /usr/local/rustup/ /usr/local/rustup/
COPY --from=rust-toolchain /usr/local/cargo/bin/ /usr/local/bin/
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl gcc jq libc6-dev openssl python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
COPY --chown=postgres:postgres . .
USER postgres
ARG SOURCE_REVISION
RUN python3 scripts/native_package.py --output /tmp/packages ${SOURCE_REVISION:+--source-revision="$SOURCE_REVISION"} \
    && mkdir /tmp/tokencraft-package \
    && tar -xzf /tmp/packages/tokencraft-*.tar.gz -C /tmp/tokencraft-package --strip-components=1

FROM public.ecr.aws/docker/library/node:22-trixie-slim@sha256:8aab0e10f343ab58893adc2250a47ec2bd1d3bf0d255e2d971a3045abbaea4e1 AS node-runtime

FROM public.ecr.aws/docker/library/debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS gateway
LABEL org.opencontainers.image.title="TokenCraft gateway" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libstdc++6 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/tokencraft
COPY --from=build /tmp/tokencraft-package/LICENSE /tmp/tokencraft-package/SECURITY.md /tmp/tokencraft-package/VERSION.json ./
COPY --from=build /tmp/tokencraft-package/catalog/ ./catalog/
COPY --from=build /tmp/tokencraft-package/contracts/ ./contracts/
COPY --from=build /tmp/tokencraft-package/deploy/postgres/ ./deploy/postgres/
COPY --from=build /tmp/tokencraft-package/bin/api-gateway /tmp/tokencraft-package/bin/admin-cli /usr/local/bin/
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=build /tmp/tokencraft-package/plugins/providers/inference/ ./plugins/providers/inference/
COPY deploy/container/provider-pilot.mjs deploy/container/hosted-catalog.mjs deploy/container/catalog-view.mjs ./
USER 65532:65532
EXPOSE 4000
ENTRYPOINT ["api-gateway"]

FROM postgres-runtime AS demo
LABEL org.opencontainers.image.title="TokenCraft local demo" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl jq openssl socat \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o postgres -g postgres -m 0700 /var/lib/postgresql/data/tokencraft
WORKDIR /opt/tokencraft
COPY --from=build /tmp/tokencraft-package/ ./
ENV PATH="/opt/tokencraft/bin:${PATH}"
COPY --chmod=0755 deploy/container/run-demo.sh /usr/local/bin/tokencraft-container-demo
USER postgres
EXPOSE 14000
STOPSIGNAL SIGTERM
ENTRYPOINT ["tokencraft-container-demo"]
