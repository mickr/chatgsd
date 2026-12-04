# Design: product cache invalidation

Caching is one of the classic hard problems in computing. This document proposes a change to how the product cache is kept fresh.

Background

Product pages read from a cache that sits in front of the catalogue service. Each entry expires 15 minutes after it is written. When a merchant edits a product, the old page can be served until the entry expires. The cache holds about 4 million entries and answers 96% of product reads.

The problem

Stale pages are now the largest source of merchant complaints. Support logged 212 tickets about stale prices in March, up from 60 in January. In 31 of those cases a customer paid a price the merchant had already changed. Shortening the expiry to one minute was tried in February. It cut stale reads but raised load on the catalogue service by 70%, and the hit rate fell to 81%. Any fixed expiry trades staleness against load, and no setting gives us both.

Proposal

The cache should key each entry by product version instead of expiring it on a timer. Every product already carries a version number that rises on each edit. A read would fetch the current version from a small lookup table and then ask the cache for that exact version. An edited product gets a new key at once, so a stale page cannot be served. Old versions are never read again and fall out of the cache when it needs the space.

Cost

The lookup adds one read per request. In a test on staging it added 2 ms to the median page and nothing measurable at the 99th percentile. This assumes the version table fits in memory, which holds at the current catalogue size of 9 million products. The lookup table could become a bottleneck if the catalogue grows tenfold.

Rollout

Ship behind a flag and enable it for 5% of merchants first. Dmitri Kowalczuk will build the lookup table by April 18. Sunita Rao will run the staging comparison again with production traffic replayed. Whether search result pages need the same treatment is not decided.

Alternatives

Purging entries on edit was considered. It needs every writer to know every cache key, and two past incidents came from a writer that forgot one. The team has a lot of experience with caching, which will help.

In conclusion, this design represents a meaningful step forward.
