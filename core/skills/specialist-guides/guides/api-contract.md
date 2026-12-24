# API contracts

For a surface other code or teams build against.

## The bar

Name the consumers before writing a field. A contract designed against one imagined caller is a private interface with a public URL.

Write it in whatever form the repository already uses, an IDL or schema file where one exists and prose with examples where one does not. Match the existing convention rather than introducing a second one, and put the file where the service's other contracts live.

Version from the first line, and write the compatibility rule down per field. Which fields are additive-safe, which are frozen, which carry a deprecation window, and what happens to a client that ignores the window.

Cover the failure shapes, not only the success shape. Error codes, retry semantics, idempotency keys, pagination past the last page, and what a timeout says about whether the write landed. Consumers integrate against the error path more often than the happy one.

## Report

- The contract path and its version.
- The compatibility rule per field, with the deprecation window where one applies.
- The named consumers, and which of them are already building.
- The failure shapes covered, and the ones deliberately left out with a reason.
