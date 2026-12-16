# Sparkplug B notes

## Protocol
- Topics: `spBv1.0/{group}/{NBIRTH|NDEATH|NDATA|NCMD}/{node}` and `.../{DBIRTH|DDEATH|DDATA|DCMD}/{node}/{device}`; host state on `spBv1.0/STATE/{host}`.
- Payload: protobuf (Eclipse Tahu `sparkplug_b.proto`). Timestamps are epoch milliseconds.
- DATA messages may carry only an alias; the name and datatype come from the BIRTH. A client that connects mid-session cannot name them until a rebirth (NCMD `Node Control/Rebirth` = true).
- One seq counter per edge node across NBIRTH(0)/DBIRTH/NDATA/DDATA/DDEATH, wrapping 255 -> 0.
- NDEATH carries bdSeq, which must equal the NBIRTH bdSeq.
- Signed ints travel as unsigned two's complement (8, 16 or 32 bits wide depending on the library); the decoder accepts both widths.

## Health checks
- bdSeq missing, or mismatched between NBIRTH and NDEATH
- `is_historical` set on bdSeq (Ignition silently drops the NDEATH)
- NBIRTH seq not 0
- NBIRTH without `Node Control/Rebirth`
- Sequence gaps, with expected and received values
- DDATA before DBIRTH
- Aliases never defined in a BIRTH
- Retained Sparkplug messages
- Timestamps in seconds instead of milliseconds
- No NBIRTH within 10 s of a rebirth request

## Writing to metrics
A write is an NCMD (node metric) or DCMD (device metric) carrying the metric name and/or alias, datatype and new value;
commands carry no seq. Negative Int8/16/32 are encoded as 32-bit two's complement (Tahu/Ignition convention). The edge node
decides whether to apply it and reports the result in its next DATA message; there is no acknowledgement.

## Report-by-exception
An old "last reported" time means the value has not changed, not that the tag is stale or offline.
