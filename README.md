# PawAdopt Server

This is the backend API for PawAdopt. It manages users, pets, adoption requests, and wishlists. The frontend talks to this server through cookie-based JWT authentication, so protected actions stay secure without exposing the token in local storage.

Live API: `https://pawadopt-server.onrender.com`

## Submission Links

Client-side GitHub Repository: [https://github.com/CreativeGhalib/pawadopt-client](https://github.com/CreativeGhalib/pawadopt-client)

Server-side GitHub Repository: [https://github.com/CreativeGhalib/pawadopt-server](https://github.com/CreativeGhalib/pawadopt-server)

Live Website Link: [https://pawadopt-client.vercel.app](https://pawadopt-client.vercel.app)

## Main Features

- Issues JWT tokens and stores them in HTTPOnly cookies.
- Stores all platform data in MongoDB.
- Lets users browse pets with search, species filtering, status filtering, and sorting.
- Lets owners add, edit, and delete only their own pet listings.
- Blocks owners from requesting adoption for their own pets.
- Approves only one adoption request for a pet and rejects the other pending requests.
- Supports wishlist add, list, and remove actions.
- Includes a `/health/db` route to confirm the database connection.

## Packages Used

| Package | Why it is used |
| --- | --- |
| `express` | API server and route handling |
| `mongodb` | Native MongoDB driver |
| `jsonwebtoken` | JWT creation and verification |
| `cookie-parser` | Read and clear HTTPOnly auth cookies |
| `cors` | Allow the deployed client to call the API |
| `dotenv` | Load local environment variables |
| `nodemon` | Restart server during development |

## Local Setup

Install dependencies:

```bash
npm install
```

Create a `.env` file:

```bash
PORT=8000
DB_URI=mongodb+srv://username:password@cluster.mongodb.net/?retryWrites=true&w=majority
DB_NAME=pawadopt
JWT_SECRET=replace_with_a_long_random_secret
FIREBASE_PROJECT_ID=your_firebase_project_id
CLIENT_URL=http://localhost:5173
NODE_ENV=development
DNS_SERVERS=8.8.8.8,1.1.1.1
```

Start in development mode:

```bash
npm run dev
```

Start in production mode:

```bash
npm start
```

## API Routes

### System

| Method | Route | Access | Purpose |
| --- | --- | --- | --- |
| GET | `/` | Public | Basic server check |
| GET | `/health/db` | Public | MongoDB ping check |

### Auth and Users

| Method | Route | Access | Purpose |
| --- | --- | --- | --- |
| POST | `/jwt` | Public | Verify a Firebase ID token, create a JWT cookie, and upsert user |
| POST | `/users` | Private | Save or update the signed-in user's profile |
| POST | `/logout` | Public | Clear auth cookie |
| GET | `/me` | Private | Return current user info |

### Pets

| Method | Route | Access | Purpose |
| --- | --- | --- | --- |
| GET | `/pets` | Public | Browse pets |
| GET | `/pets/featured` | Public | Get six latest available pets |
| GET | `/pets/:id` | Public | Get one pet profile with private contact information removed |
| POST | `/pets` | Private | Add a pet listing |
| PATCH | `/pets/:id` | Owner only | Update a listing |
| DELETE | `/pets/:id` | Owner only | Delete a listing and its requests |
| GET | `/my-listings` | Private | Get current user's listings |

### Adoption Requests

| Method | Route | Access | Purpose |
| --- | --- | --- | --- |
| POST | `/adoption-requests` | Private | Send an adoption request |
| GET | `/my-requests` | Private | Get requests sent by current user |
| DELETE | `/adoption-requests/:id` | Private | Cancel a sent request |
| GET | `/pets/:id/requests` | Owner only | Get requests for one pet |
| PATCH | `/adoption-requests/:id/approve` | Owner only | Approve a request |
| PATCH | `/adoption-requests/:id/reject` | Owner only | Reject a request |

### Wishlist

| Method | Route | Access | Purpose |
| --- | --- | --- | --- |
| POST | `/wishlists` | Private | Save a pet |
| GET | `/wishlists` | Private | Get saved pets |
| DELETE | `/wishlists/:petId` | Private | Remove a saved pet |

## Query Examples

```text
/pets?search=milo
/pets?species=Cat,Dog
/pets?status=available
/pets?sort=fee-asc
```

## Deployment Notes

The server is deployed on Render. MongoDB credentials, JWT secret, client URL, and DNS settings are stored as environment variables in the Render dashboard.

The public chat assistant uses `GEMINI_API_KEY` in the server environment. Its default model is `gemini-3.1-flash-lite`. Set `GEMINI_MODEL` to use another Gemini text model that supports structured responses. The browser calls `POST /assistant/chat`. The server sends the question and up to four previous exchanges to Google, and does not store transcripts in MongoDB. The rest of the API can run without a Gemini key.

## Bangladesh pet services marketplace

The client exposes `/services` for discovery and `/dashboard/marketplace` for customer requests and provider tools. A provider signs in with a verified Firebase email, submits an offer, and an operator reviews it before publication. Set `MARKETPLACE_REVIEWER_UIDS` to a comma-separated list of trusted Firebase account UIDs to enable the operator's **Review listings** tab. The reviewer should check the business identity, contact, and service claims. The reviewer cannot publish their own listing.

Providers can list veterinary visits, diagnostics, home visits, grooming, boarding, fostering, daycare, walking, transport, and supplies. Providers can list bookable start dates or track available product units. Confirmation records the total BDT quote, next step, and appointment time where applicable. Confirmed tracked orders reserve stock, and cancellation returns it. Customers can request a revised booking date or cancel a confirmed arrangement. Providers can record a collection or delivery reference. Payment and invoicing are arranged directly between the provider and customer. Listings go back into review when edited.

The `/community` page lets verified users submit lost, found, and rescue reports. Reviewers use **My reports** to publish or reject reports with a reason. Tips and the tip sender's contact email are visible only to the report owner. Set `COMMUNITY_RESPONDER_URL` to a verified HTTPS rescue contact page if one is available. Community reports do not dispatch emergency responders or send location alerts.

## Shelter subscriptions

Shelters can create a free workspace from the dashboard after verifying their Firebase email. Owners use Shelter Teams to invite or remove staff. Share the PawAdopt link with invited staff so they can sign in with the verified invite address and accept the invitation in Shelter Teams. Staff can manage listings and adoption decisions for their assigned shelters. Profile settings and billing remain owner-only. Pro adds a public shelter profile and aggregate adoption reports. Pro availability is checked on the server on each request.

Listings created under a personal account stay separate. An owner can use **Move personal listings** from Shelter Teams to transfer a listing and its existing adoption requests. Only listings assigned to the workspace appear on its Pro profile and reports. Adoption submissions, approvals, deletions and transfers use MongoDB transactions, so use Atlas or a local MongoDB replica set for development and production.

Run `npm test` for the API tests. Provide `PAWADOPT_TEST_DB_URI` for a disposable MongoDB replica set to also run the adoption integration test. It creates and removes a uniquely named test database.

Use **Shelter Teams** to screen, assign, take internal notes, schedule a meet & greet, approve, and complete handover. Approval reserves the listing. Handover marks the pet adopted and closes the competing applications. Existing adopted listings are preserved. Application updates are visible in **My Requests**. **Notifications** shows team invitations, new applications, decisions, and scheduled reminders to verified accounts. Configure `RESEND_API_KEY` and a verified sender in `NOTIFICATION_FROM` for queued email delivery.

Shelter teams can import up to 100 pets per CSV, upload JPEG/PNG/WebP images up to 2 MB when adding a pet, and manage foster availability and placement history. Pro owners can configure application questions, see response and handover metrics, and download application summaries as CSV. The public shelter page supports owner-supplied English and Bengali profile text.

For online billing, configure these values on the server:

- `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` from the same Stripe environment.
- `STRIPE_PRO_PRICE_ID` for an active, fixed-price $19 USD monthly subscription.
- `CLIENT_URL` with the canonical frontend origin first when multiple origins are configured.

In Stripe, enable the hosted Customer Portal, including payment method updates and cancellation. Keep plan switching off. Point the webhook at `POST /billing/webhook` and subscribe to `checkout.session.completed`, `checkout.session.async_payment_succeeded`, and the `customer.subscription.created`, `updated`, `deleted`, `paused`, and `resumed` events. Start in test mode and verify that signup, renewal failure, and cancellation update dashboard access before enabling live payments. Session cookies issued before Firebase verification are rejected. The current client refreshes the session using a Firebase ID token.

When Stripe is unavailable, shelters can request a pilot in the dashboard. Run `node scripts/pilots.js list` from the server directory to retrieve requests, arrange the invoice with the shelter, then run `node scripts/pilots.js grant <workspace-id> <future-YYYY-MM-DD>` after confirming payment. Access expires at 00:00 UTC on the specified date. Run the command again after a confirmed renewal to extend access. The command grants access only. Invoicing, payment verification, and customer communication happen outside PawAdopt.
