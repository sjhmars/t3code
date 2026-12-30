FROM node:26.15.1-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be
RUN apt-get -o Acquire::Retries=3 update && apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
    libsecret-1-dev pkg-config build-essential git python3 fonts-liberation \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libcups2 libdbus-1-3 libdrm2 libgbm1 \
    libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 \
    libxext6 libxfixes3 libxkbcommon0 libxrandr2 libcairo2 xvfb xauth \
    && npm install -g pnpm@12.26.0 --no-audit --no-fund
ENV CI=true PLAYWRIGHT_BROWSERS_PATH=/browsers PATH=/work/node_modules/.bin:$PATH
WORKDIR /work
