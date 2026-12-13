# Checkout redesign

**Status:** Accepted, revision 2, approved 2026-12-10

## Context

One-page checkout: address, shipping and payment on a single screen, with the API doing the validation.

Workspaces: acme-api, acme-web

## The picture

![Checkout redesign, revision 2](checkout-redesign-abc123-revision-2.png)

Boxes on the approved drawing: Web app, API, Queue

## Decisions

### Validate the address in the API, not the browser

**Applies to:** API, Web app

**Trade-off:** One more round trip per keystroke pause; one source of truth for what a valid address is.

### Ship behind a per-tenant flag

**Applies to:** the whole feature

### Retire the legacy cart after launch

**Applies to:** legacy-cart (not on the approved drawing)

**Trade-off:** Two carts to support for a month.
