---
'@aws-cdk-blocks/bb-kv-store': patch
'@aws-cdk-blocks/admin-ui': patch
---

In local development, a write to a `KVStore` no longer rewrites the whole data file, so its cost depends on the size of the item and not of the store. The format of `store.json` is unchanged, and a dev server that is killed in the middle of a write no longer loses the items of the store. The behaviour of the dashboard is unchanged.
