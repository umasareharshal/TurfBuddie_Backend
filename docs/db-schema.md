# Firestore schema (introspected)

- Generated: 2026-11-25T16:53:30.927Z
- Project: `turf-buddies`
- Sample size: up to 200 docs per collection, 20 per subcollection
- Read-only run. No document IDs or personal data are included; only types, formats and enum-like values.

## Collections

| Collection                  | Docs (count) | Sampled | Doc ID format     | Subcollections |
| --------------------------- | ------------ | ------- | ----------------- | -------------- |
| `admins`                    | 3            | 3       | firebase-id       |                |
| `chats`                     | 2            | 2       | firebase-id       |                |
| `loyalty_history`           | 58           | 58      | firebase-id       |                |
| `loyalty_points`            | 50           | 50      | firebase-id       |                |
| `owners`                    | 10           | 10      | firebase-id       |                |
| `pendingOrders`             | 90           | 90      | firebase-id, text |                |
| `pendingRegistrations`      | 47           | 47      | text              |                |
| `pendingWhatsAppBookings`   | 7            | 7       | firebase-id       |                |
| `referrals`                 | 1            | 1       | firebase-id       |                |
| `splitGroups`               | 8            | 8       | firebase-id       |                |
| `Tournaments`               | 2            | 2       | firebase-id       | `teams`        |
| `Turfs`                     | 7            | 7       | firebase-id       |                |
| `users`                     | 233          | 200     | firebase-id       |                |
| `whatsappChatLogs`          | 261          | 200     | firebase-id       |                |
| `whatsappIncomingMessages`  | 306          | 200     | firebase-id       |                |
| `whatsappProcessedMessages` | 285          | 200     | text              |                |
| `whatsappSessions`          | 11           | 11      | phone             |                |
| `whatsappWebhookErrors`     | 29           | 29      | firebase-id       |                |
| `whatsappWebhookEvents`     | 447          | 200     | firebase-id       |                |

## `admins`

3 documents, 3 sampled.

| Field       | Type                      | Present | Notes                                                 |
| ----------- | ------------------------- | ------- | ----------------------------------------------------- |
| `createdAt` | number (1), timestamp (1) | 66.7%   | range 1755821217138..1755821217138; 2025-08 → 2025-08 |
| `email`     | string                    | 100%    | formats: email (3)                                    |
| `grantedAt` | timestamp                 | 66.7%   | 2026-11 → 2026-11                                     |
| `name`      | string                    | 66.7%   | formats: empty (1), text (1)                          |
| `phone`     | string (1), number (1)    | 66.7%   | formats: empty (1)                                    |
| `uid`       | string                    | 66.7%   | formats: firebase-id (2)                              |

## `chats`

2 documents, 2 sampled.

| Field                  | Type      | Present | Notes                    |
| ---------------------- | --------- | ------- | ------------------------ |
| `createdAt`            | timestamp | 100%    | 2026-06 → 2026-06        |
| `lastMessage`          | string    | 100%    |                          |
| `lastMessageAt`        | timestamp | 100%    | 2026-06 → 2026-06        |
| `messages`             | array     | 100%    | array len avg 2, max 3   |
| `messages[]`           | map       | 100%    |                          |
| `messages[].error`     | null      | 25%     |                          |
| `messages[].eventId`   | string    | 75%     | formats: firebase-id (3) |
| `messages[].from`      | string    | 100%    |                          |
| `messages[].sent`      | boolean   | 25%     | true 1 / false 0         |
| `messages[].text`      | string    | 100%    |                          |
| `messages[].timestamp` | timestamp | 100%    | 2026-06 → 2026-06        |
| `name`                 | string    | 100%    |                          |
| `phone`                | string    | 100%    | formats: phone (2)       |
| `unread`               | number    | 100%    | range 0..0               |

## `loyalty_history`

58 documents, 58 sampled.

| Field                | Type      | Present | Notes                                        |
| -------------------- | --------- | ------- | -------------------------------------------- |
| `amount`             | number    | 100%    | range 25..100                                |
| `context`            | map       | 3.4%    |                                              |
| `context.referralId` | string    | 100%    | formats: firebase-id (2)                     |
| `reason`             | string    | 100%    |                                              |
| `timestamp`          | timestamp | 100%    | 2025-08 → 2026-03                            |
| `type`               | string    | 100%    | values: `credit`; +1 one-off value(s) hidden |
| `userId`             | string    | 100%    | formats: firebase-id (58)                    |

## `loyalty_points`

50 documents, 50 sampled.

| Field     | Type   | Present | Notes         |
| --------- | ------ | ------- | ------------- |
| `balance` | number | 100%    | range 25..250 |

## `owners`

10 documents, 10 sampled.

| Field             | Type      | Present | Notes                        |
| ----------------- | --------- | ------- | ---------------------------- |
| `confirmPassword` | string    | 20%     |                              |
| `createdAt`       | timestamp | 90%     | 2025-08 → 2026-02            |
| `dob`             | string    | 40%     | formats: date DD/MM/YYYY (4) |
| `email`           | string    | 90%     | formats: email (9)           |
| `emailVerified`   | boolean   | 60%     | true 5 / false 1             |
| `fcmToken`        | string    | 40%     |                              |
| `gender`          | string    | 40%     | values: `Male`, `male`       |
| `name`            | string    | 90%     |                              |
| `password`        | string    | 20%     |                              |
| `phone`           | string    | 30%     | formats: phone (3)           |
| `phoneNumber`     | string    | 20%     | formats: phone (2)           |
| `role`            | string    | 20%     | values: `owner`              |
| `termsAccepted`   | boolean   | 20%     | true 2 / false 0             |
| `turfID`          | string    | 30%     | formats: firebase-id (3)     |
| `turfs`           | array     | 30%     | array len avg 0, max 1       |
| `turfs[]`         | string    | 100%    | formats: firebase-id (1)     |
| `uid`             | string    | 100%    | formats: firebase-id (10)    |

## `pendingOrders`

90 documents, 90 sampled.

| Field               | Type                        | Present | Notes                                                                                                                  |
| ------------------- | --------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| `amount`            | number                      | 87.8%   | range 406..3985; decimals                                                                                              |
| `bookingDate`       | timestamp                   | 11.1%   | 2026-04 → 2026-04                                                                                                      |
| `createdAt`         | timestamp (10), string (51) | 67.8%   | formats: iso-datetime (51); 2026-04 → 2026-04                                                                          |
| `daySlot`           | string                      | 98.9%   | values: `Friday`, `Monday`, `Saturday`, `Sunday`, `Thursday`, `Tuesday`, `Wednesday`; formats: weekday e.g. "Mon" (89) |
| `expectedAmount`    | number                      | 11.1%   | range 1116.5..1116.5; decimals                                                                                         |
| `id`                | string                      | 1.1%    | formats: empty (1)                                                                                                     |
| `monthSlot`         | string                      | 98.9%   | formats: day-month e.g. "23 May" (44), text (45)                                                                       |
| `paid`              | string                      | 87.8%   | values: `Not Paid to Owner`                                                                                            |
| `slots`             | array                       | 11.1%   | array len avg 1, max 1                                                                                                 |
| `slots[]`           | string                      | 100%    | formats: time-range e.g. "9 AM - 10 AM" (10)                                                                           |
| `splitCount`        | number                      | 31.1%   | range 1..9                                                                                                             |
| `status`            | string                      | 98.9%   | values: `pending`                                                                                                      |
| `timeSlots`         | array                       | 87.8%   | array len avg 1, max 4                                                                                                 |
| `timeSlots[]`       | string                      | 100%    | formats: time-range e.g. "9 AM - 10 AM" (103)                                                                          |
| `turfId`            | string                      | 98.9%   | formats: firebase-id (89)                                                                                              |
| `turfName`          | string                      | 11.1%   |                                                                                                                        |
| `userDetails`       | map                         | 47.8%   |                                                                                                                        |
| `userDetails.email` | string                      | 100%    | formats: email (43)                                                                                                    |
| `userDetails.name`  | string                      | 100%    |                                                                                                                        |
| `userDetails.phone` | string                      | 100%    | formats: phone (42), numeric-string (1)                                                                                |
| `userUid`           | string                      | 98.9%   | formats: firebase-id (89)                                                                                              |

## `pendingRegistrations`

47 documents, 47 sampled.

| Field             | Type                   | Present | Notes                           |
| ----------------- | ---------------------- | ------- | ------------------------------- |
| `amount`          | number                 | 100%    | range 400..2500                 |
| `captainName`     | string                 | 100%    |                                 |
| `captainPhone`    | string                 | 100%    | formats: phone (47)             |
| `createdAt`       | string                 | 100%    | formats: iso-datetime (47)      |
| `players`         | array                  | 100%    | array len avg 5, max 9          |
| `players[]`       | string (45), map (182) | 100%    |                                 |
| `players[].name`  | string                 | 100%    |                                 |
| `players[].phone` | string                 | 100%    | formats: phone (94), empty (88) |
| `teamName`        | string                 | 100%    |                                 |
| `tournamentId`    | string                 | 100%    | formats: firebase-id (47)       |

## `pendingWhatsAppBookings`

7 documents, 7 sampled.

| Field         | Type   | Present | Notes                                       |
| ------------- | ------ | ------- | ------------------------------------------- |
| `createdAt`   | string | 100%    | formats: iso-datetime (7)                   |
| `daySlot`     | string | 100%    | formats: numeric-string (7)                 |
| `monthSlot`   | string | 100%    | values: `Jul`, `Jun`                        |
| `paymentLink` | string | 100%    | formats: url (7)                            |
| `phone`       | string | 100%    | formats: phone (7)                          |
| `refCode`     | string | 100%    |                                             |
| `status`      | string | 100%    | values: `pending_payment`                   |
| `timeSlot`    | string | 100%    | formats: time-range e.g. "9 AM - 10 AM" (7) |
| `turfId`      | string | 100%    | formats: firebase-id (7)                    |
| `turfName`    | string | 100%    |                                             |

## `referrals`

1 documents, 1 sampled.

| Field        | Type      | Present | Notes                      |
| ------------ | --------- | ------- | -------------------------- |
| `code`       | string    | 100%    |                            |
| `refereeId`  | string    | 100%    | formats: firebase-id (1)   |
| `referrerId` | string    | 100%    | formats: firebase-id (1)   |
| `status`     | string    | 100%    | +1 one-off value(s) hidden |
| `timestamp`  | timestamp | 100%    | 2025-08 → 2025-08          |

## `splitGroups`

8 documents, 8 sampled.

| Field               | Type   | Present | Notes                                                                                     |
| ------------------- | ------ | ------- | ----------------------------------------------------------------------------------------- |
| `collectedAmount`   | number | 100%    | range 0..0                                                                                |
| `createdAt`         | string | 100%    | formats: iso-datetime (8)                                                                 |
| `daySlot`           | string | 100%    | values: `Sunday`, `Thursday`; +3 one-off value(s) hidden; formats: weekday e.g. "Mon" (8) |
| `expiresAt`         | string | 100%    | formats: iso-datetime (8)                                                                 |
| `members`           | array  | 100%    | array len avg 1, max 2                                                                    |
| `members[]`         | map    | 100%    |                                                                                           |
| `members[].amount`  | number | 100%    |                                                                                           |
| `members[].email`   | string | 50%     | formats: email (5)                                                                        |
| `members[].name`    | string | 100%    |                                                                                           |
| `members[].orderId` | string | 10%     |                                                                                           |
| `members[].phone`   | string | 100%    | formats: phone (6), empty (4)                                                             |
| `members[].status`  | string | 100%    |                                                                                           |
| `members[].uid`     | string | 80%     | formats: firebase-id (8)                                                                  |
| `monthSlot`         | string | 100%    | formats: day-month e.g. "23 May" (8)                                                      |
| `organizerName`     | string | 100%    |                                                                                           |
| `organizerPhone`    | string | 100%    | formats: phone (4), empty (4)                                                             |
| `organizerUid`      | string | 100%    | formats: firebase-id (8)                                                                  |
| `perPersonAmount`   | number | 100%    | range 203..2418                                                                           |
| `splitCount`        | number | 100%    | range 1..2                                                                                |
| `status`            | string | 100%    | values: `pending`; +1 one-off value(s) hidden                                             |
| `timeSlots`         | array  | 100%    | array len avg 1, max 2                                                                    |
| `timeSlots[]`       | string | 100%    | formats: time-range e.g. "9 AM - 10 AM" (11)                                              |
| `totalAmount`       | number | 100%    | range 406..2418; decimals                                                                 |
| `turfId`            | string | 100%    | formats: firebase-id (8)                                                                  |
| `turfName`          | string | 100%    |                                                                                           |

## `Tournaments`

2 documents, 2 sampled.

| Field             | Type      | Present | Notes               |
| ----------------- | --------- | ------- | ------------------- |
| `createdAt`       | timestamp | 100%    | 2026-01 → 2026-01   |
| `description`     | string    | 100%    |                     |
| `endDate`         | timestamp | 100%    | 2026-01 → 2026-01   |
| `image`           | string    | 100%    | formats: url (2)    |
| `maxTeams`        | number    | 100%    | range 8..16         |
| `name`            | string    | 100%    |                     |
| `prizePool`       | number    | 100%    | range 10000..20000  |
| `registeredTeams` | number    | 100%    | range 2..5          |
| `registrationFee` | number    | 100%    | range 2100..2500    |
| `rules`           | string    | 100%    |                     |
| `sport`           | string    | 100%    | values: `cricket`   |
| `startDate`       | timestamp | 100%    | 2026-01 → 2026-01   |
| `status`          | string    | 100%    | values: `completed` |
| `teamSize`        | number    | 100%    | range 6..7          |
| `venue`           | string    | 100%    |                     |

### Subcollection `Tournaments/{id}/teams`

Found on 2 of 2 parent docs checked. Sampled 7 docs.

| Field             | Type      | Present | Notes                           |
| ----------------- | --------- | ------- | ------------------------------- |
| `amount`          | number    | 100%    | range 2100..2500                |
| `captainName`     | string    | 100%    |                                 |
| `captainPhone`    | string    | 100%    | formats: phone (7)              |
| `createdAt`       | string    | 100%    | formats: iso-datetime (7)       |
| `players`         | array     | 100%    | array len avg 5, max 7          |
| `players[]`       | map       | 100%    |                                 |
| `players[].name`  | string    | 100%    | formats: text (35), empty (1)   |
| `players[].phone` | string    | 94.4%   | formats: empty (22), phone (12) |
| `players[].Phone` | string    | 5.6%    | formats: empty (2)              |
| `registeredAt`    | timestamp | 100%    | 2026-01 → 2026-01               |
| `teamName`        | string    | 100%    |                                 |
| `tournamentId`    | string    | 100%    | formats: firebase-id (7)        |

## `Turfs`

7 documents, 7 sampled.

| Field                           | Type                        | Present | Notes                                                                                     |
| ------------------------------- | --------------------------- | ------- | ----------------------------------------------------------------------------------------- |
| `active`                        | boolean                     | 57.1%   | true 4 / false 0                                                                          |
| `address`                       | string                      | 100%    |                                                                                           |
| `amenities`                     | array                       | 71.4%   | array len avg 3, max 4                                                                    |
| `amenities[]`                   | string                      | 100%    | values: `Drinking Water`, `Parking`, `Washroom`; +4 one-off value(s) hidden               |
| `availability`                  | string                      | 57.1%   | values: `Active`; +1 one-off value(s) hidden                                              |
| `city`                          | string                      | 57.1%   | values: `Nagpur`; +1 one-off value(s) hidden                                              |
| `coordinates`                   | string                      | 57.1%   | formats: empty (4)                                                                        |
| `createdAt`                     | timestamp                   | 28.6%   | 2026-06 → 2026-11                                                                         |
| `formats`                       | array                       | 71.4%   | array len avg 1, max 2                                                                    |
| `formats[]`                     | string                      | 100%    | values: `5v5`, `7v7`                                                                      |
| `imageurl`                      | string                      | 100%    | formats: url (7)                                                                          |
| `isTopTurf`                     | boolean                     | 42.9%   | true 1 / false 2                                                                          |
| `location`                      | geopoint                    | 57.1%   |                                                                                           |
| `name`                          | string                      | 100%    |                                                                                           |
| `ownerId`                       | string                      | 57.1%   | formats: firebase-id (4)                                                                  |
| `price`                         | number (6), string (1)      | 100%    | formats: numeric-string (1); range 400..2000                                              |
| `rating`                        | number                      | 100%    | range 3.5..4.5; decimals                                                                  |
| `sport`                         | array                       | 57.1%   | array len avg 1, max 2                                                                    |
| `sport[]`                       | string                      | 100%    | values: `Cricket`; +1 one-off value(s) hidden                                             |
| `timeSlots`                     | array                       | 71.4%   | array len avg 24, max 65                                                                  |
| `timeSlots[]`                   | map                         | 100%    |                                                                                           |
| `timeSlots[].blockedBy`         | string                      | 14.8%   | values: `owner`                                                                           |
| `timeSlots[].blockedVia`        | string                      | 14.8%   | values: `whatsapp`                                                                        |
| `timeSlots[].bookedBy`          | string                      | 41.8%   | formats: firebase-id (51)                                                                 |
| `timeSlots[].bookingDate`       | timestamp (93), string (29) | 100%    | formats: iso-datetime (29); 2025-08 → 2026-11                                             |
| `timeSlots[].cancelledAt`       | timestamp                   | 0.8%    | 2026-04 → 2026-04                                                                         |
| `timeSlots[].commision`         | number                      | 10.7%   | range 55..60                                                                              |
| `timeSlots[].commission`        | number                      | 51.6%   | range 0..104.95; decimals                                                                 |
| `timeSlots[].daySlot`           | string                      | 100%    | formats: weekday e.g. "Mon" (107), numeric-string (15)                                    |
| `timeSlots[].deductedAmount`    | number                      | 0.8%    | range 110..110                                                                            |
| `timeSlots[].holdExpiresAt`     | string                      | 1.6%    | formats: iso-datetime (2)                                                                 |
| `timeSlots[].monthSlot`         | string                      | 100%    | formats: day-month e.g. "23 May" (122)                                                    |
| `timeSlots[].notes`             | string                      | 41.8%   | formats: empty (51)                                                                       |
| `timeSlots[].originalAmount`    | number                      | 0.8%    | range 1100..1100                                                                          |
| `timeSlots[].paid`              | string                      | 73%     | values: `Collected by Owner`, `Not Paid to Owner`, `Paid to Owner`                        |
| `timeSlots[].paymentMethod`     | string                      | 41.8%   |                                                                                           |
| `timeSlots[].paymentStatus`     | string                      | 41.8%   |                                                                                           |
| `timeSlots[].payout`            | number                      | 69.7%   | range 0..1330; decimals                                                                   |
| `timeSlots[].platformFees`      | number                      | 10.7%   | decimals                                                                                  |
| `timeSlots[].price`             | number                      | 73%     | range 0..1400; decimals                                                                   |
| `timeSlots[].refCode`           | string                      | 3.3%    |                                                                                           |
| `timeSlots[].refundAmount`      | number                      | 0.8%    | range 990..990                                                                            |
| `timeSlots[].refundStatus`      | string                      | 0.8%    | +1 one-off value(s) hidden                                                                |
| `timeSlots[].source`            | string                      | 45.1%   | values: `admin`, `whatsapp_owner`                                                         |
| `timeSlots[].splitGroupId`      | string                      | 5.7%    | formats: firebase-id (7)                                                                  |
| `timeSlots[].status`            | string                      | 100%    | values: `Confirmed`, `blocked`, `booked_offline`, `confirmed`; +1 one-off value(s) hidden |
| `timeSlots[].timeSlot`          | string                      | 100%    | formats: time-range e.g. "9 AM - 10 AM" (122)                                             |
| `timeSlots[].transactionId`     | string                      | 65.6%   |                                                                                           |
| `timeSlots[].turfId`            | string                      | 82%     | formats: firebase-id (100)                                                                |
| `timeSlots[].userDetails`       | map                         | 41.8%   |                                                                                           |
| `timeSlots[].userDetails.email` | string                      | 100%    | formats: empty (51)                                                                       |
| `timeSlots[].userDetails.name`  | string                      | 100%    |                                                                                           |
| `timeSlots[].userDetails.phone` | string                      | 100%    | formats: phone (51)                                                                       |
| `timeSlots[].userUid`           | string                      | 87.7%   | formats: firebase-id (31), text (76)                                                      |
| `updatedAt`                     | timestamp                   | 57.1%   | 2026-05 → 2026-11                                                                         |

## `users`

233 documents, 200 sampled.

| Field           | Type                   | Present | Notes                                                                                                                                                                   |
| --------------- | ---------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `area`          | string                 | 48%     | formats: empty (48), text (48)                                                                                                                                          |
| `city`          | string (188), null (4) | 96%     | formats: empty (48), text (140)                                                                                                                                         |
| `createdAt`     | timestamp              | 47%     | 2025-07 → 2026-11                                                                                                                                                       |
| `dob`           | string (189), null (4) | 96.5%   | formats: date DD/MM/YYYY (184), text (5)                                                                                                                                |
| `email`         | string                 | 97.5%   | formats: email (195)                                                                                                                                                    |
| `emailVerified` | boolean                | 54.5%   | true 78 / false 31                                                                                                                                                      |
| `fcmToken`      | string                 | 0.5%    |                                                                                                                                                                         |
| `fcmTokens`     | array                  | 1%      | array len avg 2, max 3                                                                                                                                                  |
| `fcmTokens[]`   | string                 | 100%    |                                                                                                                                                                         |
| `fullname`      | string                 | 2%      |                                                                                                                                                                         |
| `gender`        | string (189), null (4) | 96.5%   | values: `Female`, `Male`; +1 one-off value(s) hidden                                                                                                                    |
| `lastLoginAt`   | timestamp              | 1%      | 2026-11 → 2026-11                                                                                                                                                       |
| `mobile`        | string (188), null (4) | 96%     | formats: empty (48), phone (140)                                                                                                                                        |
| `name`          | string                 | 98%     | formats: text (191), firebase-id (1), empty (2), email (1), phone (1)                                                                                                   |
| `phone`         | string                 | 1.5%    | formats: phone (3)                                                                                                                                                      |
| `phoneNumber`   | string                 | 1%      | formats: phone (2)                                                                                                                                                      |
| `pincode`       | string (188), null (4) | 96%     | formats: empty (48), numeric-string (139), text (1)                                                                                                                     |
| `referralCode`  | string                 | 42.5%   | formats: empty (66), text (18), numeric-string (1)                                                                                                                      |
| `role`          | string                 | 34.5%   | values: `owner`, `user`                                                                                                                                                 |
| `state`         | string (188), null (4) | 96%     | values: `Andhra Pradesh`, `Delhi`, `Karnataka`, `Madhya Pradesh`, `Maharashtra`, `Tamil Nadu`, `Telangana`; +6 one-off value(s) hidden; formats: empty (48), text (140) |
| `uid`           | string                 | 51.5%   | formats: firebase-id (103)                                                                                                                                              |
| `updatedAt`     | timestamp              | 1%      | 2026-11 → 2026-11                                                                                                                                                       |

## `whatsappChatLogs`

261 documents, 200 sampled.

| Field                 | Type                 | Present | Notes                                                                                           |
| --------------------- | -------------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `data`                | map (65), null (135) | 100%    |                                                                                                 |
| `data.available`      | number               | 6.2%    | range 15..15                                                                                    |
| `data.availableCount` | number               | 4.6%    | range 15..15                                                                                    |
| `data.blockedCount`   | number               | 7.7%    | range 1..13                                                                                     |
| `data.bookedCount`    | number               | 9.2%    | range 0..2                                                                                      |
| `data.citiesCount`    | number               | 21.5%   | range 1..11                                                                                     |
| `data.city`           | string               | 10.8%   | values: `Nagpur`; +1 one-off value(s) hidden                                                    |
| `data.count`          | number               | 7.7%    | range 1..4                                                                                      |
| `data.mobile`         | string               | 12.3%   | formats: phone (8)                                                                              |
| `data.ownerName`      | string               | 12.3%   |                                                                                                 |
| `data.refCode`        | string               | 13.8%   |                                                                                                 |
| `data.removedCount`   | number               | 3.1%    | range 1..13                                                                                     |
| `data.revenue`        | number               | 4.6%    | range 0..2200                                                                                   |
| `data.timeSlot`       | string               | 9.2%    | formats: time-range e.g. "9 AM - 10 AM" (6)                                                     |
| `data.turf`           | string               | 13.8%   | values: `Box Story Turf`, `CC Turf, Pardi`, `CC Turf, Ram Nagar`; +2 one-off value(s) hidden    |
| `data.turfId`         | string               | 41.5%   | formats: firebase-id (27)                                                                       |
| `data.turfName`       | string               | 12.3%   |                                                                                                 |
| `data.turfsCount`     | number               | 7.7%    | range 1..7                                                                                      |
| `message`             | string               | 100%    | formats: text (196), day-month e.g. "23 May" (1), time-range e.g. "9 AM - 10 AM" (2), empty (1) |
| `phone`               | string               | 100%    | formats: phone (200)                                                                            |
| `step`                | string               | 100%    |                                                                                                 |
| `timestamp`           | string               | 100%    | formats: iso-datetime (200)                                                                     |

## `whatsappIncomingMessages`

306 documents, 200 sampled.

| Field         | Type                    | Present | Notes                                                                                    |
| ------------- | ----------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `from`        | string                  | 100%    | formats: phone (199), empty (1)                                                          |
| `processedAt` | string                  | 100%    | formats: iso-datetime (200)                                                              |
| `text`        | string (190), null (10) | 100%    | formats: numeric-string (19), text (159), phone (11), time-range e.g. "9 AM - 10 AM" (1) |
| `timestamp`   | number                  | 100%    | range 1781023777511..1795073595294                                                       |
| `type`        | string                  | 100%    | values: `text`                                                                           |

## `whatsappProcessedMessages`

285 documents, 200 sampled.

| Field         | Type      | Present | Notes                |
| ------------- | --------- | ------- | -------------------- |
| `phone`       | string    | 100%    | formats: phone (200) |
| `processedAt` | timestamp | 100%    | 2026-06 → 2026-11    |

## `whatsappSessions`

11 documents, 11 sampled.

| Field               | Type                 | Present | Notes                                                           |
| ------------------- | -------------------- | ------- | --------------------------------------------------------------- |
| `availableSlots`    | null (1), array (1)  | 18.2%   | array len avg 15, max 15                                        |
| `availableSlots[]`  | string               | 100%    | formats: time-range e.g. "9 AM - 10 AM" (15)                    |
| `lastCommand`       | string               | 100%    | values: `owner_verified`, `welcome`; +3 one-off value(s) hidden |
| `ownerId`           | string               | 36.4%   | formats: firebase-id (4)                                        |
| `ownerName`         | string               | 36.4%   |                                                                 |
| `ownerPhone`        | string               | 36.4%   | formats: phone (4)                                              |
| `ownerTurfId`       | string               | 36.4%   | formats: firebase-id (4)                                        |
| `ownerTurfName`     | string               | 36.4%   |                                                                 |
| `ownerVerified`     | boolean              | 36.4%   | true 4 / false 0                                                |
| `selectedTurf`      | map                  | 18.2%   |                                                                 |
| `selectedTurf.id`   | string               | 100%    | formats: firebase-id (2)                                        |
| `selectedTurf.name` | string               | 100%    |                                                                 |
| `updatedAt`         | number               | 100%    | range 1781026227447..1790652851089                              |
| `waitingFor`        | string (6), null (1) | 63.6%   | values: `owner_command`; +2 one-off value(s) hidden             |

## `whatsappWebhookErrors`

29 documents, 29 sampled.

| Field                                                            | Type    | Present | Notes                                 |
| ---------------------------------------------------------------- | ------- | ------- | ------------------------------------- |
| `error`                                                          | string  | 100%    |                                       |
| `event`                                                          | string  | 100%    | values: `message.received`            |
| `payload`                                                        | map     | 100%    |                                       |
| `payload.data`                                                   | map     | 100%    |                                       |
| `payload.data.data`                                              | map     | 86.2%   |                                       |
| `payload.data.data.field`                                        | string  | 100%    | values: `messages`                    |
| `payload.data.data.value`                                        | map     | 100%    |                                       |
| `payload.data.data.value.contacts`                               | array   | 100%    | array len avg 1, max 1                |
| `payload.data.data.value.contacts[]`                             | map     | 100%    |                                       |
| `payload.data.data.value.contacts[].profile`                     | map     | 72%     |                                       |
| `payload.data.data.value.contacts[].profile.name`                | string  | 100%    |                                       |
| `payload.data.data.value.contacts[].user_id`                     | string  | 100%    |                                       |
| `payload.data.data.value.contacts[].wa_id`                       | string  | 100%    | formats: phone (25)                   |
| `payload.data.data.value.messages`                               | array   | 100%    | array len avg 1, max 1                |
| `payload.data.data.value.messages[]`                             | map     | 100%    |                                       |
| `payload.data.data.value.messages[].audio`                       | map     | 4%      |                                       |
| `payload.data.data.value.messages[].audio.id`                    | string  | 100%    | formats: numeric-string (1)           |
| `payload.data.data.value.messages[].audio.mime_type`             | string  | 100%    |                                       |
| `payload.data.data.value.messages[].audio.sha256`                | string  | 100%    |                                       |
| `payload.data.data.value.messages[].audio.url`                   | string  | 100%    | formats: url (1)                      |
| `payload.data.data.value.messages[].audio.voice`                 | boolean | 100%    | true 1 / false 0                      |
| `payload.data.data.value.messages[].errors`                      | array   | 28%     | array len avg 1, max 1                |
| `payload.data.data.value.messages[].errors[]`                    | map     | 100%    |                                       |
| `payload.data.data.value.messages[].errors[].code`               | number  | 100%    |                                       |
| `payload.data.data.value.messages[].errors[].error_data`         | map     | 100%    |                                       |
| `payload.data.data.value.messages[].errors[].error_data.details` | string  | 100%    |                                       |
| `payload.data.data.value.messages[].errors[].message`            | string  | 100%    |                                       |
| `payload.data.data.value.messages[].errors[].title`              | string  | 100%    |                                       |
| `payload.data.data.value.messages[].from`                        | string  | 100%    | formats: phone (25)                   |
| `payload.data.data.value.messages[].from_user_id`                | string  | 100%    |                                       |
| `payload.data.data.value.messages[].id`                          | string  | 100%    |                                       |
| `payload.data.data.value.messages[].image`                       | map     | 24%     |                                       |
| `payload.data.data.value.messages[].image.caption`               | string  | 16.7%   |                                       |
| `payload.data.data.value.messages[].image.id`                    | string  | 100%    | formats: numeric-string (6)           |
| `payload.data.data.value.messages[].image.mime_type`             | string  | 100%    |                                       |
| `payload.data.data.value.messages[].image.sha256`                | string  | 100%    |                                       |
| `payload.data.data.value.messages[].image.url`                   | string  | 100%    | formats: url (6)                      |
| `payload.data.data.value.messages[].text`                        | map     | 44%     |                                       |
| `payload.data.data.value.messages[].text.body`                   | string  | 100%    |                                       |
| `payload.data.data.value.messages[].timestamp`                   | string  | 100%    | formats: phone (25)                   |
| `payload.data.data.value.messages[].type`                        | string  | 100%    |                                       |
| `payload.data.data.value.messages[].unsupported`                 | map     | 28%     |                                       |
| `payload.data.data.value.messages[].unsupported.raw_type`        | string  | 100%    |                                       |
| `payload.data.data.value.messages[].unsupported.type`            | string  | 100%    |                                       |
| `payload.data.data.value.messaging_product`                      | string  | 100%    | values: `whatsapp`                    |
| `payload.data.data.value.metadata`                               | map     | 100%    |                                       |
| `payload.data.data.value.metadata.display_phone_number`          | string  | 100%    | formats: phone (25)                   |
| `payload.data.data.value.metadata.phone_number_id`               | string  | 100%    | formats: numeric-string (25)          |
| `payload.data.some_field`                                        | string  | 3.4%    | +1 one-off value(s) hidden            |
| `payload.data.value`                                             | map     | 10.3%   |                                       |
| `payload.data.value.contacts`                                    | array   | 100%    | array len avg 1, max 1                |
| `payload.data.value.contacts[]`                                  | map     | 100%    |                                       |
| `payload.data.value.contacts[].wa_id`                            | string  | 100%    | formats: phone (3)                    |
| `payload.data.value.messages`                                    | array   | 100%    | array len avg 1, max 1                |
| `payload.data.value.messages[]`                                  | map     | 100%    |                                       |
| `payload.data.value.messages[].from`                             | string  | 100%    | formats: phone (3)                    |
| `payload.data.value.messages[].id`                               | string  | 100%    |                                       |
| `payload.data.value.messages[].text`                             | map     | 100%    |                                       |
| `payload.data.value.messages[].text.body`                        | string  | 100%    | formats: text (1), numeric-string (2) |
| `payload.event`                                                  | string  | 100%    | values: `message.received`            |
| `timestamp`                                                      | string  | 100%    | formats: iso-datetime (29)            |

## `whatsappWebhookEvents`

447 documents, 200 sampled.

| Field                                                            | Type                   | Present | Notes                                                                                   |
| ---------------------------------------------------------------- | ---------------------- | ------- | --------------------------------------------------------------------------------------- |
| `createdAt`                                                      | timestamp              | 100%    | 2026-06 → 2026-11                                                                       |
| `event`                                                          | string                 | 100%    | values: `message.received`, `message.sent`                                              |
| `payload`                                                        | map                    | 100%    |                                                                                         |
| `payload.data`                                                   | map                    | 100%    |                                                                                         |
| `payload.data.data`                                              | map                    | 92.5%   |                                                                                         |
| `payload.data.data.data`                                         | map                    | 27%     |                                                                                         |
| `payload.data.data.data.chat`                                    | map                    | 98%     |                                                                                         |
| `payload.data.data.data.chat.contact`                            | map                    | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact_id`                         | number                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.address`                    | string (25), null (24) | 100%    | formats: json-like (25)                                                                 |
| `payload.data.data.data.chat.contact.ai_assistance_enabled`      | number                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.avatar`                     | null                   | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.country_code`               | string                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.created_at`                 | string                 | 100%    | formats: datetime "YYYY-MM-DD HH:MM:SS" (49)                                            |
| `payload.data.data.data.chat.contact.created_by`                 | number                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.deleted_at`                 | null                   | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.email`                      | null                   | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.first_name`                 | string                 | 100%    | formats: text (48), empty (1)                                                           |
| `payload.data.data.data.chat.contact.formatted_phone_number`     | string                 | 100%    | formats: phone (49)                                                                     |
| `payload.data.data.data.chat.contact.full_name`                  | string                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.id`                         | number                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.is_favorite`                | number                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.last_name`                  | string                 | 100%    | formats: empty (49)                                                                     |
| `payload.data.data.data.chat.contact.latest_chat_created_at`     | string                 | 100%    | formats: datetime "YYYY-MM-DD HH:MM:SS" (49)                                            |
| `payload.data.data.data.chat.contact.lead_status_id`             | null                   | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.metadata`                   | string (25), null (24) | 100%    | formats: json-like (25)                                                                 |
| `payload.data.data.data.chat.contact.organization_id`            | number                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.phone`                      | string                 | 100%    | formats: phone (49)                                                                     |
| `payload.data.data.data.chat.contact.source_id`                  | null                   | 100%    |                                                                                         |
| `payload.data.data.data.chat.contact.updated_at`                 | string                 | 100%    | formats: datetime "YYYY-MM-DD HH:MM:SS" (49)                                            |
| `payload.data.data.data.chat.contact.uuid`                       | string                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.created_at`                         | string                 | 100%    | formats: datetime "YYYY-MM-DD HH:MM:SS" (49)                                            |
| `payload.data.data.data.chat.deleted_at`                         | null                   | 98%     |                                                                                         |
| `payload.data.data.data.chat.deleted_by`                         | null                   | 98%     |                                                                                         |
| `payload.data.data.data.chat.group_id`                           | null                   | 98%     |                                                                                         |
| `payload.data.data.data.chat.id`                                 | number                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.is_read`                            | number                 | 98%     | range 0..0                                                                              |
| `payload.data.data.data.chat.media`                              | null                   | 98%     |                                                                                         |
| `payload.data.data.data.chat.media_id`                           | null                   | 100%    |                                                                                         |
| `payload.data.data.data.chat.metadata`                           | string                 | 100%    | formats: json-like (49)                                                                 |
| `payload.data.data.data.chat.organization_id`                    | number                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.sender_wa_id`                       | null                   | 98%     |                                                                                         |
| `payload.data.data.data.chat.status`                             | string                 | 100%    | values: `delivered`; +1 one-off value(s) hidden                                         |
| `payload.data.data.data.chat.type`                               | string                 | 100%    | values: `outbound`                                                                      |
| `payload.data.data.data.chat.user_id`                            | number                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.uuid`                               | string                 | 100%    |                                                                                         |
| `payload.data.data.data.chat.wam_id`                             | string                 | 100%    |                                                                                         |
| `payload.data.data.data.contacts`                                | array                  | 98%     | array len avg 1, max 1                                                                  |
| `payload.data.data.data.contacts[]`                              | map                    | 100%    |                                                                                         |
| `payload.data.data.data.contacts[].input`                        | string                 | 100%    | formats: phone (49)                                                                     |
| `payload.data.data.data.contacts[].wa_id`                        | string                 | 100%    | formats: phone (49)                                                                     |
| `payload.data.data.data.error`                                   | map                    | 2%      |                                                                                         |
| `payload.data.data.data.error.code`                              | number                 | 100%    |                                                                                         |
| `payload.data.data.data.error.fbtrace_id`                        | string                 | 100%    |                                                                                         |
| `payload.data.data.data.error.is_transient`                      | boolean                | 100%    | true 1 / false 0                                                                        |
| `payload.data.data.data.error.message`                           | string                 | 100%    |                                                                                         |
| `payload.data.data.data.error.type`                              | string                 | 100%    | +1 one-off value(s) hidden                                                              |
| `payload.data.data.data.messages`                                | array                  | 98%     | array len avg 1, max 1                                                                  |
| `payload.data.data.data.messages[]`                              | map                    | 100%    |                                                                                         |
| `payload.data.data.data.messages[].id`                           | string                 | 100%    |                                                                                         |
| `payload.data.data.data.messages[].message_status`               | string                 | 2%      |                                                                                         |
| `payload.data.data.data.messaging_product`                       | string                 | 98%     | values: `whatsapp`                                                                      |
| `payload.data.data.field`                                        | string                 | 72.4%   | values: `messages`                                                                      |
| `payload.data.data.message`                                      | string                 | 0.5%    |                                                                                         |
| `payload.data.data.success`                                      | boolean                | 27%     | true 49 / false 1                                                                       |
| `payload.data.data.value`                                        | map                    | 73%     |                                                                                         |
| `payload.data.data.value.contacts`                               | array                  | 100%    | array len avg 1, max 1                                                                  |
| `payload.data.data.value.contacts[]`                             | map                    | 100%    |                                                                                         |
| `payload.data.data.value.contacts[].profile`                     | map                    | 70.4%   |                                                                                         |
| `payload.data.data.value.contacts[].profile.name`                | string                 | 100%    |                                                                                         |
| `payload.data.data.value.contacts[].user_id`                     | string                 | 99.3%   |                                                                                         |
| `payload.data.data.value.contacts[].wa_id`                       | string                 | 100%    | formats: phone (135)                                                                    |
| `payload.data.data.value.messages`                               | array                  | 100%    | array len avg 1, max 1                                                                  |
| `payload.data.data.value.messages[]`                             | map                    | 100%    |                                                                                         |
| `payload.data.data.value.messages[].audio`                       | map                    | 0.7%    |                                                                                         |
| `payload.data.data.value.messages[].audio.id`                    | string                 | 100%    | formats: numeric-string (1)                                                             |
| `payload.data.data.value.messages[].audio.mime_type`             | string                 | 100%    |                                                                                         |
| `payload.data.data.value.messages[].audio.sha256`                | string                 | 100%    |                                                                                         |
| `payload.data.data.value.messages[].audio.url`                   | string                 | 100%    | formats: url (1)                                                                        |
| `payload.data.data.value.messages[].audio.voice`                 | boolean                | 100%    | true 1 / false 0                                                                        |
| `payload.data.data.value.messages[].errors`                      | array                  | 1.5%    | array len avg 1, max 1                                                                  |
| `payload.data.data.value.messages[].errors[]`                    | map                    | 100%    |                                                                                         |
| `payload.data.data.value.messages[].errors[].code`               | number                 | 100%    |                                                                                         |
| `payload.data.data.value.messages[].errors[].error_data`         | map                    | 100%    |                                                                                         |
| `payload.data.data.value.messages[].errors[].error_data.details` | string                 | 100%    |                                                                                         |
| `payload.data.data.value.messages[].errors[].message`            | string                 | 100%    |                                                                                         |
| `payload.data.data.value.messages[].errors[].title`              | string                 | 100%    |                                                                                         |
| `payload.data.data.value.messages[].from`                        | string                 | 100%    | formats: phone (135)                                                                    |
| `payload.data.data.value.messages[].from_user_id`                | string                 | 99.3%   |                                                                                         |
| `payload.data.data.value.messages[].id`                          | string                 | 99.3%   |                                                                                         |
| `payload.data.data.value.messages[].image`                       | map                    | 1.5%    |                                                                                         |
| `payload.data.data.value.messages[].image.caption`               | string                 | 50%     |                                                                                         |
| `payload.data.data.value.messages[].image.id`                    | string                 | 100%    | formats: numeric-string (2)                                                             |
| `payload.data.data.value.messages[].image.mime_type`             | string                 | 100%    |                                                                                         |
| `payload.data.data.value.messages[].image.sha256`                | string                 | 100%    |                                                                                         |
| `payload.data.data.value.messages[].image.url`                   | string                 | 100%    | formats: url (2)                                                                        |
| `payload.data.data.value.messages[].text`                        | map                    | 96.3%   |                                                                                         |
| `payload.data.data.value.messages[].text.body`                   | string                 | 100%    | formats: text (112), phone (6), numeric-string (10), time-range e.g. "9 AM - 10 AM" (2) |
| `payload.data.data.value.messages[].timestamp`                   | string                 | 99.3%   | formats: phone (134)                                                                    |
| `payload.data.data.value.messages[].type`                        | string                 | 99.3%   |                                                                                         |
| `payload.data.data.value.messages[].unsupported`                 | map                    | 1.5%    |                                                                                         |
| `payload.data.data.value.messages[].unsupported.raw_type`        | string                 | 100%    |                                                                                         |
| `payload.data.data.value.messages[].unsupported.type`            | string                 | 100%    |                                                                                         |
| `payload.data.data.value.messaging_product`                      | string                 | 99.3%   | values: `whatsapp`                                                                      |
| `payload.data.data.value.metadata`                               | map                    | 99.3%   |                                                                                         |
| `payload.data.data.value.metadata.display_phone_number`          | string                 | 100%    | formats: phone (134)                                                                    |
| `payload.data.data.value.metadata.phone_number_id`               | string                 | 100%    | formats: numeric-string (134)                                                           |
| `payload.data.from`                                              | string                 | 0.5%    | formats: phone (1)                                                                      |
| `payload.data.full_name`                                         | string                 | 2%      |                                                                                         |
| `payload.data.message`                                           | string                 | 2.5%    |                                                                                         |
| `payload.data.phone`                                             | string                 | 2.5%    | formats: phone (5)                                                                      |
| `payload.data.status`                                            | string                 | 0.5%    | +1 one-off value(s) hidden                                                              |
| `payload.data.value`                                             | map                    | 5%      |                                                                                         |
| `payload.data.value.contacts`                                    | array                  | 100%    | array len avg 1, max 1                                                                  |
| `payload.data.value.contacts[]`                                  | map                    | 100%    |                                                                                         |
| `payload.data.value.contacts[].profile`                          | map                    | 10%     |                                                                                         |
| `payload.data.value.contacts[].profile.name`                     | string                 | 100%    |                                                                                         |
| `payload.data.value.contacts[].user_id`                          | string                 | 10%     |                                                                                         |
| `payload.data.value.contacts[].wa_id`                            | string                 | 100%    | formats: phone (10)                                                                     |
| `payload.data.value.messages`                                    | array                  | 100%    | array len avg 1, max 1                                                                  |
| `payload.data.value.messages[]`                                  | map                    | 100%    |                                                                                         |
| `payload.data.value.messages[].from`                             | string                 | 100%    | formats: phone (10)                                                                     |
| `payload.data.value.messages[].from_user_id`                     | string                 | 10%     |                                                                                         |
| `payload.data.value.messages[].id`                               | string                 | 60%     |                                                                                         |
| `payload.data.value.messages[].text`                             | map                    | 100%    |                                                                                         |
| `payload.data.value.messages[].text.body`                        | string                 | 100%    | formats: text (8), numeric-string (2)                                                   |
| `payload.data.value.messages[].timestamp`                        | string                 | 10%     | formats: phone (1)                                                                      |
| `payload.data.value.messages[].type`                             | string                 | 10%     |                                                                                         |
| `payload.data.value.messaging_product`                           | string                 | 10%     | +1 one-off value(s) hidden                                                              |
| `payload.data.value.metadata`                                    | map                    | 10%     |                                                                                         |
| `payload.data.value.metadata.display_phone_number`               | string                 | 100%    | formats: phone (1)                                                                      |
| `payload.data.value.metadata.phone_number_id`                    | string                 | 100%    | formats: numeric-string (1)                                                             |
| `payload.event`                                                  | string                 | 100%    | values: `message.received`, `message.sent`                                              |
| `read`                                                           | boolean                | 2.5%    | true 0 / false 5                                                                        |
| `supported`                                                      | boolean                | 100%    | true 200 / false 0                                                                      |
