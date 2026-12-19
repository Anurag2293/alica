FROM ubuntu:24.04 AS builder

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    cmake \
    ninja-build \
    git \
    libboost-filesystem-dev \
    libboost-system-dev \
    libyaml-cpp-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
COPY . /src

# Build and install the core ALICA runtime + alica_sim_run into /opt/alica.
RUN set -eu; \
    for pkg in \
      alica_solver_interface \
      alica_engine \
      alica_dynamic_loading \
      alica_standard_library \
      alica_sim; do \
      cmake -S "/src/$pkg" -B "/tmp/build/$pkg" -G Ninja \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_INSTALL_PREFIX=/opt/alica \
        -DCMAKE_PREFIX_PATH=/opt/alica \
        -DBUILD_TESTING=OFF; \
      cmake --build "/tmp/build/$pkg" -j "$(nproc)"; \
      cmake --install "/tmp/build/$pkg"; \
    done

FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    ALICA_SIM_RUN=/opt/alica/bin/alica_sim_run \
    LD_LIBRARY_PATH=/opt/alica/lib \
    PATH="/opt/alica/bin:${PATH}"

RUN apt-get update && apt-get install -y --no-install-recommends \
    libboost-filesystem1.83.0 \
    libboost-system1.83.0 \
    libyaml-cpp0.8 \
    python3 \
    python3-pip \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /opt/alica /opt/alica
COPY services/match_worker /opt/alica-match-worker

RUN pip3 install --no-cache-dir --break-system-packages /opt/alica-match-worker \
    && useradd --create-home --uid 10001 alica

USER alica
WORKDIR /home/alica

ENTRYPOINT ["alica-match-worker"]
