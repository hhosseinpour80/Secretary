# Secretary conversation design

## Capture and feedback
- **Dump First, Structure Silently:** Users can send a voice note, a free-form message in English or Persian, or a forwarded message. One message can create several entries.
- **Optimistic Persistence:** Save the original message or Telegram file reference before extracting entries. Offer a one-tap Undo capture action on confirmations.
- **Visual Scannability:** Use short labels and Telegram HTML formatting (`<b>`, `<i>`, `<code>`, `<blockquote>`). Avoid walls of text.
- **Dates and language:** Use English for the interface and show Gregorian dates in the configured time zone. Interpret Jalali dates in Persian captures and preserve the original language of saved entries.

## Entries
- 📌 **Task:** Actionable items with or without deadlines.
- 📅 **Event:** Time-bound calendar occurrences.
- 💡 **Idea:** Brainstorms, product concepts, or creative sparks.
- 🧠 **Memory / Note:** Podcasts listened to, facts, quotes, or reference info.
- ⚙️ **Rule:** System instructions defined by the user.
- ⏰ **Reminder:** Scheduled notifications.

### Priority & Context Badges
- 🔴 `High` | 🟡 `Medium` | 🟢 `Low`
- 🏷 `#Work` | `#Personal` | `#Startup`
