# Dropyard

Check-in, photos and billing for a wood drop-off yard that is not always staffed.

Drivers scan a code at the gate, register once (phone number and a PIN), pick their load size,
photograph the load and submit. The owner sees every load with its photos, who owes what,
and can mark loads paid, bill accounts, flag bad loads and ban people who dump what the yard refuses.

- `docs/` is the web app (GitHub Pages). One file, no build step.
- `supabase/functions/dropyard/` is the API (a Supabase edge function).
- `supabase/migrations/` is the database: a private `dropyard` schema and a private photo bucket.

## How it fits together

The page calls the function at `/functions/v1/dropyard/api/<action>`. The function is the only thing
that can reach the data; nothing in the `dropyard` schema is exposed through Supabase's public API.
PINs and the owner passcode are stored hashed. Photos are private and served through short-lived links.

## First run

Open the site, tap "Yard owner sign-in" and set the owner passcode. The first person to do this owns
the yard, so do it right after deploying. Then open Settings to set the yard name, phone, hours,
prices and (optionally) a payment link, and print the gate sign.

## Deploy

```bash
supabase db query --linked -f supabase/migrations/20261214000001_init.sql
```

```bash
supabase functions deploy dropyard --no-verify-jwt --use-api
```

If the Supabase project changes, update the `API` address near the top of the script in `docs/index.html`.

## Online payment

There is no card processing built in. Settings takes a payment link (Square, Stripe, PayPal, Venmo);
customers then get a "Pay online" button, and the owner marks the load paid when the money arrives.

## Logo, terms and after-hours drops

- **Logo:** the owner uploads it under Settings. It shows at the top of every screen, on the gate sign and on statements.
- **Terms:** the owner uploads the yard's contract as a PDF (up to 8 MB) or as photos of the pages (up to 12). New customers
  tick "I have read and agree to the terms" to register; anyone who has not agreed to the current version is asked before
  their next check-in. Uploading a new version asks everyone again. Each customer's page shows when they agreed.
- **After hours:** customers billed on account can check in outside yard hours (a switch under Hours, on by default).
  Those loads are tagged "After hours" and go on the account. The "Yard is closed" switch still stops everyone.

The logo and terms live in the public `dropyard-public` storage bucket; load photos stay in the private one.
