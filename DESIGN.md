# DESIGN.md — Secretary UX & conversational UI System

## 1. Core UX Philosophy (ADHD-Friendly & Zero-Friction)
- **Dump First, Structure Silently:** The user sends voice notes, messy Farsi/English text, or forwarded messages. The bot NEVER forces the user into multi-step questionnaires.
- **Optimistic Persistence:** Everything is saved immediately as a Raw Capture and structured into entities. If there is slight ambiguity, the bot saves the best guess and offers a 1-tap Inline Keyboard to adjust.
- **Visual Scannability:** Responses must be compact, structured, and easy to scan in under 3 seconds using Telegram HTML formatting (`<b>`, `<i>`, `<code>`, `<blockquote>`). Avoid walls of text.
- **Bilingual & Bi-Calendar Native:** Seamlessly process Farsi, English, and Finglish. Always display dates in both **Jalali (شمسی)** as primary and **Gregorian (میلادی)** or relative time as secondary context (e.g., `شنبه ۴ آبان (فردا - ۱۵:۰۰)`).

## 2. Visual Hierarchy & Iconography System (Status & Entities)
- 📌 **Task (تسک / اقدام):** Actionable items with or without deadlines.
- 📅 **Event (رویداد / جلسه):** Time-bound calendar occurrences.
- 💡 **Idea (ایده):** Brainstorms, product concepts, or creative sparks.
- 🧠 **Memory / Note (حافظه / یادداشت):** Podcasts listened to, facts, quotes, or reference info.
- ⚙️ **Rule (قانون رفتاری):** System instructions defined by the user.
- ⏰ **Reminder (یادآور):** Scheduled notifications.

### Priority & Context Badges
- 🔴 `High` | 🟡 `Medium` | 🟢 `Low`
- 🏷 `#Work` (شرکت) | `#Personal` (شخصی) | `#Startup` (پروژه/استارتاپ)