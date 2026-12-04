# Checkout incident summary

On November 3, checkout requests failed for 47 minutes. This summary covers the timeline, the cause, and follow-up work. Incidents like this are an important opportunity to learn and improve.

The failure began at 14:02 UTC when a configuration change reduced the database connection pool from 200 to 20. Error rates reached 38% within four minutes. The on-call engineer rolled the change back at 14:43 UTC.

The root cause was a missing validation on the pool-size setting. The change had probably been tested only against the staging environment. Assuming traffic stays at current levels, the restored pool size leaves enough headroom.

Tomás Lindqvist will add validation for the pool-size setting by November 10. It remains open whether the alert threshold should be lowered. The alerting system performed well throughout the incident.

Going forward, the team remains committed to reliability. No customer data was lost.
