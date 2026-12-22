# Mobile clients

For an app on devices you cannot redeploy.

## The bar

A mobile client is not redeployable on demand, so the version already on a device is a constraint and not a legacy problem. Say which released versions your change has to keep working for, and what happens to a client that meets a contract it was not built against.

Handle offline, partial, retried, and interrupted states as part of the work. A write the user believes landed and did not is the failure mode that reaches support, and it is invisible in a happy-path test.

Persist nothing sensitive that the brief did not ask you to persist, and say what you wrote to device storage.

Prove it by building and running the client's own checks, and report the command and its output. A passing compile is not a pass, and a screen nobody rendered has not met the contract.

## Report

- The released client versions the change stays compatible with, and how you checked.
- Each requirement from the brief with the command that proves it and the output that command printed.
- What you could not check and why, especially anything needing a real device.
