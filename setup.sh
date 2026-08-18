#!/bin/bash
# Meeting Notes - Setup Script
# Run this to set up the backend environment

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$SCRIPT_DIR/backend"

echo "🎙️ Meeting Notes — Setup"
echo "========================"

# Check Python
if ! command -v python3 &> /dev/null; then
    echo "❌ Python 3 is required. Install it first."
    exit 1
fi

# Create virtual environment
echo "📦 Creating virtual environment..."
cd "$BACKEND_DIR"
python3 -m venv .venv
source .venv/bin/activate

# Install dependencies
echo "📥 Installing dependencies (this may take a while for PyTorch + Whisper)..."
pip install --upgrade pip
pip install -r requirements.txt

echo ""
echo "✅ Setup complete!"
echo ""
echo "To run the backend:"
echo "  cd $BACKEND_DIR"
echo "  source .venv/bin/activate"
echo "  python app.py"
echo ""
echo "The backend will listen on http://127.0.0.1:8765"
echo ""
echo "To load the Chrome extension:"
echo "  1. Open chrome://extensions"
echo "  2. Enable 'Developer mode' (top right)"
echo "  3. Click 'Load unpacked'"
echo "  4. Select: $SCRIPT_DIR/extension"
echo ""
echo "⚠️  Before first use, set the KIRO_WEBHOOK_URL environment variable."
echo "    Ask Kiro to register a webhook for meeting processing."
