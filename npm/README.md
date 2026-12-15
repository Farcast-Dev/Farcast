# Farcast

Run coding agents in parallel and check their work before you ship. This package installs the `farcast` CLI and the `farcast-mcp` stdio MCP server.

```sh
npm install -g farcast
farcast --help
```

To run the MCP server without a global install:

```sh
npx -y -p farcast farcast-mcp
```

Prebuilt binaries cover Linux (glibc) and macOS on x64 and arm64. npm downloads only the one for your machine, through an optional dependency such as `@farcast/linux-x64`, and runs no install scripts.

Next, follow the [setup guide](https://github.com/Farcast-Dev/Farcast/blob/main/setup.md) to connect GitHub and your agents.
