---
'@aws-cdk-blocks/bb-file-bucket': patch
---

On AWS, `FileBucket.listVersions(path)` no longer reads the versions of every other key that starts with `path`, so listing `img1` in a bucket that also holds `img10`, `img11` and so on takes as many S3 requests as `img1` alone needs.
