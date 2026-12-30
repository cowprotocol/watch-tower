# Watch-Tower for Programmatic Orders 🐄🤖

## Overview

The [programmatic order](https://docs.cow.fi/cow-protocol/concepts/order-types/programmatic-orders) framework requires a watch-tower to monitor the blockchain for new orders, and to post them to the [CoW Protocol `OrderBook` API](https://docs.cow.fi/cow-protocol/reference/apis/orderbook). The watch-tower is a standalone application that can be run locally as a script for development, or deployed as a docker container to a server, or dappnode.

## Deployment

If running your own watch-tower instance, you will need the following:

- An RPC node connected to the Ethereum mainnet, Arbitrum One, Gnosis Chain, Base, or Sepolia.
- Internet access to the [CoW Protocol `OrderBook` API](https://docs.cow.fi/cow-protocol/reference/apis/orderbook).

**CAUTION**: Conditional order types may consume considerable RPC calls.

**NOTE**: `deployment-block` refers to the block number at which the **`ComposableCoW`** contract was deployed to the respective chain. This is used to optimise the watch-tower by only fetching events from the blockchain after this block number. Refer to [Deployed Contracts](https://github.com/cowprotocol/composable-cow#deployed-contracts) for the respective chains.

**NOTE**: The `pageSize` option is used to specify the number of blocks to fetch from the blockchain when querying historical events (`eth_getLogs`). The default is `5000`, which is the maximum number of blocks that can be fetched in a single request from Infura. If you are running the watch-tower against your own RPC, you may want to set this to `0` to fetch all blocks in one request, as opposed to paging requests.

### Aave protection

The borrower sets two health factors. The first tells Watchtower when to repay debt. The second is the target after repayment. The borrower's Protector contract registers a conditional order with ComposableCoW.

#### Enable Aave polling on one chain

1. Set `aaveProtectionHandler` to the address of the contract that builds repayment orders.
2. Select the **Protector contract address** with `--only-owner`. If you omit that flag, set `ACCEPT` for each Protector in `filterPolicy.owners`. The Protector owns the conditional order. The borrower owns the Aave position.
3. Add each Protector address to `aaveDeployments`. Set `version` to 3 or 4 and `codeHash` to the Keccak-256 hash of the Protector's deployed runtime bytecode. Watchtower checks that hash before requesting a quote.

Allowlist the Protector **before the borrower registers**. Watchtower skips registrations from owners outside the allowlist. Adding a Protector later does not replay blocks already saved in the registry. If Watchtower skipped a registration, the borrower needs to register again after the operator updates the allowlist.

Watchtower first checks whether it already submitted a repayment for this conditional order. If protection is needed and there's no saved order to track, it asks the Orderbook how much collateral the repayment will cost. A live poll checks for competing orders before submitting the signed repayment. A dry run skips tracking and stops after verifying the signed order.

Watchtower aims for the target. For an exact BUY, set `repayment.requestedPrincipal` in debt token base units for one pair (include both reserve IDs on V4). By default each fill must improve health and may finish below target. Set `partiallyFillable` to `false` in `aaveDeployments` to require one fill that reaches target. After a restart, Watchtower checks the saved order ID for fills.

`aavePollingConcurrency` sets the maximum number of owners Watchtower can poll together. It defaults to one. Only owners whose orders all use the Aave handler can run together. Watchtower checks each owner's orders in sequence.

For HTTP polling, use an RPC endpoint that supports JSON-RPC batches. When a poll needs position data, Watchtower checks the chain once and groups calls for the same block. It fetches quote inputs only when needed and reuses them across approved pairs. Each read gets up to 15 seconds, including retries, and must finish before the poll deadline. It cancels a request after two seconds or when the read deadline expires, whichever comes first.

If time remains, Watchtower retries a timeout, network failure or HTTP 408, 502, 503 or 504 once. It skips the retry when the server sends `Retry-After`. These retries never send orders.

The `/metrics` endpoint reports the delay from block time to the start of polling (`watch_tower_poll_lag_seconds`), time spent on each order stage (`watch_tower_order_stage_duration_seconds`), and RPC attempts and failures (`watch_tower_rpc_read_duration_seconds` and `watch_tower_rpc_read_failures_total`).

### Docker

The preferred method of deployment is using `docker`. The watch-tower is available as a docker image on [GitHub](https://github.com/cowprotocol/watch-tower/pkgs/container/watch-tower). The tags available are:

- `latest` - the latest version of the watch-tower.
- `vX.Y.Z` - the version of the watch-tower.
- `main` - the latest version of the watch-tower on the `main` branch.
- `pr-<PR_NUMBER>` - the latest version of the watch-tower on the PR.

As an example, to run the latest version of the watch-tower via `docker`:

```bash
docker run --rm -it \
  -v "$(pwd)/config.json.example:/config.json" \
  ghcr.io/cowprotocol/watch-tower:latest \
  run \
  --config-path /config.json
```

**NOTE**: See the example `config.json.example` for an example configuration file.

### DAppNode

For [DAppNode](https://dappnode.com), the watch-tower is available as a package. This package is held in a [separate repository](https://github.com/cowprotocol/dappnodepackage-cow-watch-tower).

### Running locally

#### Requirements

- `node` (`>= v18.0.0`, with built-in `fetch`)
- `yarn`

#### CLI

```bash
# Install dependencies
yarn
# Run watch-tower
yarn cli run --config-path ./config.json
```

## Architecture

### Events

The watch-tower monitors the following events:

- `ConditionalOrderCreated` - emitted when a _single_ new conditional order is created.
- `MerkleRootSet` - emitted when a new merkle root (ie. `n` conditional orders) is set for a safe.

When a new event is discovered, the watch-tower will:

1. Fetch the conditional order(s) from the blockchain.
2. Post the **discrete** order(s) to the [CoW Protocol `OrderBook` API](https://docs.cow.fi/cow-protocol/reference/apis/orderbook).

### Storage (registry)

The watch-tower stores the following state:

- All owners (ie. safes) that have created at least one conditional order.
- All conditional orders by safe that have not expired or been cancelled.

As orders expire, or are cancelled, they are removed from the registry to conserve storage space.

#### Database

The chosen architecture for the storage is a NoSQL (key-value) store. The watch-tower uses the following:

- [`level`](https://www.npmjs.com/package/level)
- Default location: `$PWD/database`

`LevelDB` is chosen it it provides [ACID](https://en.wikipedia.org/wiki/ACID) guarantees, and is a simple key-value store. The watch-tower uses the `level` package to provide a simple interface to the database. All writes are batched, and if a write fails, the watch-tower will throw an error and exit. On restarting, the watch-tower will attempt to re-process from the last block that was successfully indexed, resulting in the database becoming eventually consistent with the blockchain.

##### Schema

The following keys are used:

- `LAST_PROCESSED_BLOCK` - the last block (number, timestamp, and hash) that was processed by the watch-tower.
- `CONDITIONAL_ORDER_REGISTRY` - the registry of conditional orders by safe.
- `CONDITIONAL_ORDER_REGISTRY_VERSION` - the version of the registry. This is used to migrate the registry when the schema changes.
- `LAST_NOTIFIED_ERROR` - the last time an error was notified via Slack. This is used to prevent spamming the slack channel.
- `AAVE_ORDER_PAYLOADS` holds the signed requests for pending Aave orders, keyed by order ID. Anyone with a valid request can submit it. Keep database copies private.

##### Rolling back a Watchtower upgrade

An older binary can remove a registration and leave its signed request behind, even if both versions use registry version 2. The next startup will refuse to load that chain.

1. Before upgrading, stop Watchtower and back up the entire LevelDB directory. Keep the orders, signed requests and block checkpoint together. Public dumps omit signed requests and cannot restore the database.
2. Before rolling back, stop the new version and preserve its database separately. Check outstanding order IDs against the Orderbook and settlement events. Wait for live orders to settle or expire and reconcile fills before resuming submissions.
3. Run the older version on a separate copy of its pre-upgrade backup. Let it replay from that checkpoint. Never point it at the upgraded database. If you lack a consistent backup or cannot confirm an order's status, keep that chain stopped until you can recover it with a compatible version.

### Logging

To control logging level, you can set the `LOG_LEVEL` environment variable with one of the following values: `TRACE`, `DEBUG`, `INFO`, `WARN`, `ERROR`:

```ini
LOG_LEVEL=WARN
```

Additionally, you can enable module specific logging by specifying the log level for the module name:

```ini
# Enable logging for an specific module (chainContext in this case)
LOG_LEVEL=chainContext=INFO

# Of-course, you can provide the root log level, and the override at the same time
#   - All loggers will have WARN level
#   - Except the "chainContext" which will have INFO level
LOG_LEVEL=WARN,chainContext=INFO
```

You can specify more than one overrides

```ini
LOG_LEVEL=chainContext=INFO,_placeOrder=TRACE
```

The module definition is actually a regex pattern, so you can make more complex definitions:

```ini
# Match a logger using a pattern
#  Matches: chainContext:processBlock:100:30212964
#  Matches: chainContext:processBlock:1:30212964
#  Matches: chainContext:processBlock:5:30212964
LOG_LEVEL=chainContext:processBlock:(\d{1,3}):(\d*)$=DEBUG

# Another example
#  Matches: chainContext:processBlock:100:30212964
#  Matches: chainContext:processBlock:1:30212964
#  But not: chainContext:processBlock:5:30212964
LOG_LEVEL=chainContext:processBlock:(100|1):(\d*)$=DEBUG
```

Combine all of the above to control the log level of any modules:

```ini
 LOG_LEVEL="WARN,commands=DEBUG,^checkForAndPlaceOrder=WARN,^chainContext=INFO,_checkForAndPlaceOrder:1:=INFO" yarn cli
```

### API Server

Commands that run the watch-tower in a watching mode, will also start an API server. By default the API server will start on port `8080`. You can change the port using the `--api-port <apiPort>` CLI option.

If one network fails to initialize, the other networks can still start. `/health` returns HTTP 503 and lists those failures in `failedNetworks`. A one-shot run exits with code 1 after processing the networks that started.

The server exposes automatically:

- An API, with:
  - Version info: [http://localhost:8080/api/version](http://localhost:8080/api/version)
  - Config: [http://localhost:8080/api/config](http://localhost:8080/api/config)
  - Dump Database: `http://localhost:8080/api/dump/:chainId` e.g. [http://localhost:8080/api/dump/1](http://localhost:8080/api/dump/1)
- Prometheus Metrics: [http://localhost:8080/metrics](http://localhost:8080/metrics)

You can prevent the API server from starting by setting the `--disable-api` flag for the `run` command.

The `/api/version` endpoint, exposes the information in the `package.json`. This can be helpful to identify the version of the watch-tower. Additionally, for environments using `docker`, the environment variable `DOCKER_IMAGE_TAG` can be used to specify the Docker image tag used.

## Developers

### Requirements

- `node` (`>= v18.0.0`, with built-in `fetch`)
- `yarn`
- `npm`

### Local development

It is recommended to test against the Goerli testnet. To run the watch-tower:

```bash
# Install dependencies
yarn
# Run watch-tower
yarn cli run --config-path ./config.json
```

### Testing

To run the tests:

```bash
yarn test
```

### Linting / Formatting

```bash
# To lint the code
yarn lint
```

```bash
# To fix linting errors
yarn lint:fix
```

```bash
# To format the code
yarn fmt
```

### Building the docker image

To build the docker image:

```bash
docker build -t watch-tower .
```
