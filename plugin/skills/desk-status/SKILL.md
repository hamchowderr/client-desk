---
name: desk-status
description: Report where retainer clients and their requests stand, from the Client Desk. Use for "what's due today", "where are we with <client>", "what's active", morning check-ins, or before replying to a client about status.
---

# Reporting status

## Across all clients

Use `show_board` when the host can show it (Claude renders it as an interactive command center). Otherwise `digest`. Lead with what needs Chowderr:

1. **Replies overdue**, then **replies due today**. The Retainer page promises: sent before 10pm the client's time on a business day, the reply lands that day. Any client-visible move by Chowderr (scoping, queueing, a client-visible update) counts as the reply.
2. Active work per client, and anything in review waiting on the client's OK.
3. Requests waiting on a client, and what was asked.
4. Held requests whose check-again date has come (`checkAgain`). Leave out other held work unless asked.

Keep it to what changed or needs action. Don't list clients with nothing open unless asked.

## One client

`get_client` gives the retainer (status, next charge, paused months, active limit), active work, queue in order, intake and items in review. For one request's history, `get_request`.

## Their week, and billing

`weekly_recap` shows one client's last seven days (delivered, in progress, waiting on them, up next); from its screen Chowderr can email it to them (`send_recap`). Only send it when Chowderr says to. `billing_history` shows a client's plan, next charge, paused months and Stripe payments.

## Adding a client

Use `new_client` with whatever Chowderr has said (name, contact, email, rate, first charge date). It opens a form; Chowderr checks it and presses Create, which adds the client, their main contact, the retainer and the kickoff in one step. Don't call `create_client`, `add_contact` and `start_retainer` separately unless the form can't show.

## Putting a request on hold

`hold_request` stops one request without finishing it: it leaves the queue, frees its slot and isn't waiting or overdue. Give the reason and, if Chowderr names one, the date to check again. The client sees "On hold" but not the reason, and gets no message unless Chowderr asks for one (`tellClient`). `resume_request` puts it back: queued work at the back of the queue, started work at the front. Nothing resumes by itself.

## Pausing one of a client's customers

When a customer leaves or stops, `pause_customer` puts all their open requests on hold in one step, and new requests for them go straight on hold. `resume_customer` brings back what the pause held; requests held by themselves stay on hold. Pick the smallest stop that fits: one request (`hold_request`), one customer (`pause_customer`), the whole client for a month with billing (`pause_month`).

## Writing to a client

Only client-visible updates reach them: `add_update` with `visibility: "client"`. When an update asks the client to do something (steps to follow, questions to answer, a decision), pass `asksClient: true` instead, or use `wait_on_client`: the request moves to waiting on them and onto their to-do with that update as its next step. Open it with the step itself ("Your next step: …"), because the to-do shows its first paragraph. Those, deliveries (`deliver_request`) and questions (`wait_on_client`) are also emailed to the client's people, so write them to be read on their own. Internal notes never leave the desk. Write in plain words, lead with what changed and what happens next, and never promise a date the queue doesn't support.
