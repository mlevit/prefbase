# Security policy

## Reporting a vulnerability

Please report a vulnerability **privately**. Use GitHub's private vulnerability reporting: open the **Security** tab of this
repository and choose **Report a vulnerability**. Do not open a public issue or pull request for it.

Say what you found, the version or commit, and how to reproduce it. You get an answer within a week. A confirmed
vulnerability is fixed in a new release, and the release notes credit you unless you prefer not to be named.

## What is in scope

- The server: its HTTP API (`/api/v1` and `/api/admin`), the admin sign-in, the trusted-proxy mode, and the tokens.
- The function sandbox: a function preference runs JavaScript in a QuickJS engine inside the server. Anything that lets
  a function read a file, reach the network beyond `PREFBASE_FUNCTION_ALLOWED_HOSTS`, read an environment variable beyond
  `PREFBASE_FUNCTION_ENV`, or outlast its limits is in scope.
- The SDKs and the command line tool.

## Supported versions

Only the latest release gets a fix.
