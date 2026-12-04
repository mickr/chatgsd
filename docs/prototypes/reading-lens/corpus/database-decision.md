# Decision: orders database

DynamoDB looked like the obvious answer when this review began. This memo records what we looked at and where we landed.

The orders table has grown to 410 million rows and gains about 30 million a month. Peak write load reached 2,300 transactions per second during the November sale. Two queries in the reporting path now take more than 8 seconds at peak.

We tested three options over four weeks. Partitioning the orders table by month cut the slow reporting queries from 8 seconds to 600 ms on a copy of production. A DynamoDB prototype handled 10,000 writes per second without strain. It also needed 23 of our 61 queries rewritten, because they join across tables. A read replica alone did not help, since the slow queries were already running against one.

The write load is not the problem we have. Reporting queries are, and partitioning fixes them without touching application code. Assuming growth holds near 30 million rows a month, partitioned Postgres gives us about three years before writes become the limit. The migration estimate for DynamoDB was five engineers for two quarters. That estimate could be low, because nobody on the team has run DynamoDB in production.

There was some good discussion about managed services in general, which we will not repeat here.

We are staying on Postgres and will not migrate to DynamoDB this year. Kenji Watanabe will roll out monthly partitioning by February 20. Revisit this decision if peak writes pass 6,000 per second. Whether the archive tables should be partitioned too is still open.

Thanks to everyone who took part in the review.
