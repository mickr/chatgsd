# Billing migration: status for the week of May 18

It has been a busy and productive week for the migration team. Here is where things stand.

Customer records finished moving on Tuesday, with 1.2 million accounts transferred and 340 flagged for manual review. Invoices are 70% moved. The payment-method transfer has not started, because the vendor's export tool failed twice on cards saved before 2019. The vendor shipped a fix on Thursday, which we have not yet tested.

The reporting module is the slowest part. It has 48 reports, and each takes about two days to rebuild and check. At that rate reporting alone needs 19 working weeks from one engineer, and we have two engineers and six weeks.

The migration is two weeks behind and will miss June 30 unless reporting is cut from this phase. Finance uses only 11 of the 48 reports each month, according to the access logs. Assuming finance can work from those 11 through the summer, the rest can follow in a second phase.

Rebuild the 11 reports first and move the other 37 to phase two. The old system's licence ends on July 31, so a slip past June 30 leaves one month of margin. Renewing that licence for a quarter costs $64,000.

The vendor's fix may not cover every pre-2019 card. Whether the 340 flagged accounts can be cleaned up by script is still unknown. Anneke Visser will test the export fix on Monday. Rafael Monteiro will confirm the list of 11 reports with finance by Wednesday.

The team continues to show great dedication.
