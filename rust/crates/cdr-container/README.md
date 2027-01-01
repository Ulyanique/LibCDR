# cdr-container

ZIP / ZCF archive layer for modern CorelDRAW documents.

Responsibilities:

- open and validate the container
- read `mimetype`
- enumerate entries
- unpack / extract
- expose a format-agnostic archive tree
