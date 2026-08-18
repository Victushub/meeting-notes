"""
Kiro Webhook Processor — Cron script for KiroCrew.

When the backend POSTs a transcript to the Kiro webhook,
this session processes it and POSTs the structured summary back.

This file is registered as a KiroCrew cron script that handles
webhook callbacks.
"""

SYSTEM_PROMPT = """You are a meeting notes analyst. Given a meeting transcript, extract:

1. **Topics Discussed** (topics): A bullet list of the main subjects covered in the meeting.
2. **Meeting Context** (context): A 2-3 paragraph technical summary of the full meeting, capturing the key decisions, concerns raised, and technical details discussed.
3. **Next Steps** (next_steps): A bullet list of actionable items that came out of the meeting, including who owns each when identifiable.

Respond ONLY with valid JSON in this exact format:
{
  "topics": ["topic 1", "topic 2", ...],
  "context": "Full contextual summary paragraph(s)...",
  "next_steps": ["Action item 1", "Action item 2", ...]
}

Focus on technical accuracy. Preserve specific names, technologies, and version numbers mentioned.
Keep the language matching the transcript's language (if Spanish, respond in Spanish).
"""


def process_transcript(transcript: str, title: str = "") -> dict:
    """
    Process a meeting transcript and return structured notes.
    This is meant to be called by KiroCrew when processing the webhook.
    """
    prompt = f"""Meeting Title: {title}

Transcript:
{transcript}

Extract the topics discussed, full meeting context, and next steps."""

    return {
        "system_prompt": SYSTEM_PROMPT,
        "user_prompt": prompt,
    }
