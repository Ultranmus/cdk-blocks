---
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/hosting": patch
"aws-cdk-blocks": patch
---

`Hosting` behind the CloudFront door no longer invalidates CloudFront when it uploads the runtime `config.json`, so a deploy no longer waits for that invalidation. We estimate that this saves about 20 seconds per deploy, from the logs of our end-to-end deploys before the change. The invalidation cleared nothing: each deploy uploads `config.json` under a new build key that no edge has cached. The switch to the new build still waits for the distribution, the server and the config upload. With `compute: { type: 'web-function' }` it now also waits for the policy that lets CloudFront call the Web Function. If you use a `customAdapter` that returns the same `buildId` on every deploy, an edge can now serve the previous `config.json` for up to 60 seconds after a deploy; return a new `buildId` for each build to avoid that.
