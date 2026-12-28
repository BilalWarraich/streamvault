# Hardhat image used for both the local chain and the one-shot deployer.
# The compiler is the npm-pinned solc-js, so the build needs no network after npm ci.
FROM node:22-slim
WORKDIR /app
ENV HARDHAT_DISABLE_TELEMETRY_PROMPT=true
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/indexer/package.json packages/indexer/
RUN npm ci -w packages/contracts --no-audit --no-fund
COPY packages/contracts packages/contracts
WORKDIR /app/packages/contracts
RUN npx hardhat compile
EXPOSE 8545
CMD ["npx", "hardhat", "node", "--hostname", "0.0.0.0"]
