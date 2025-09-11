import os
import sqlite3
import uuid
from pathlib import Path
from datetime import datetime
from typing import Optional
from fastapi import FastAPI, Request, BackgroundTasks, UploadFile, File, Form
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from fastapi.middleware.cors import CORSMiddleware
import chromadb
import asyncio
import aiofiles
from dotenv import load_dotenv

# --------------------------
# Load environment variables
# --------------------------
load_dotenv()
GROQ_API_KEY = os.getenv("GROQ_API_KEY")
GROQ_DEFAULT_VOICE = os.getenv("GROQ_DEFAULT_VOICE", "Arista-PlayAI")
GROQ_LLM_MODEL = os.getenv("GROQ_LLM_MODEL", "llama-3.3-70b-versatile")

# --------------------------
# Paths setup
# --------------------------
BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "conversations.db"
CHROMA_PATH = BASE_DIR / "chroma_db"
STATIC_PATH = BASE_DIR / "static"
TEMPLATES_PATH = BASE_DIR / "templates"
STATIC_PATH.mkdir(exist_ok=True)
TEMPLATES_PATH.mkdir(exist_ok=True)

# --------------------------
# Groq client
# --------------------------
try:
    from groq import Groq
    groq_client = Groq(api_key=GROQ_API_KEY) if GROQ_API_KEY else None
except Exception:
    groq_client = None

# --------------------------
# FastAPI setup
# --------------------------
app = FastAPI(title="Groq Voice Agent", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.mount("/static", StaticFiles(directory=str(STATIC_PATH)), name="static")
templates = Jinja2Templates(directory=str(TEMPLATES_PATH))

# --------------------------
# Database setup
# --------------------------
def init_database():
    conn = sqlite3.connect(DB_PATH)
    cursor = conn.cursor()
    cursor.execute('''
        CREATE TABLE IF NOT EXISTS conversations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
            user_message TEXT NOT NULL,
            agent_response TEXT NOT NULL,
            response_time_ms INTEGER DEFAULT 0,
            conversation_mode TEXT DEFAULT 'voice',
            metadata TEXT DEFAULT '{}'
        )
    ''')
    cursor.execute('''
        CREATE TABLE IF NOT EXISTS user_sessions (
            session_id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            start_time DATETIME DEFAULT CURRENT_TIMESTAMP,
            end_time DATETIME,
            total_messages INTEGER DEFAULT 0,
            avg_response_time REAL DEFAULT 0
        )
    ''')
    conn.commit()
    conn.close()

def get_db_connection():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn

def get_chroma_collection():
    try:
        client = chromadb.PersistentClient(path=str(CHROMA_PATH))
        return client.get_or_create_collection(
            name="conversations",
            metadata={"hnsw:space": "cosine"}
        )
    except Exception as e:
        print(f"ChromaDB error: {e}")
        return None

init_database()
chroma_collection = get_chroma_collection()

# --------------------------
# Groq TTS
# --------------------------
async def generate_tts(text: str, voice: str = GROQ_DEFAULT_VOICE) -> Optional[str]:
    if not text.strip() or not groq_client:
        return None
    audio_file = STATIC_PATH / f"tts_{uuid.uuid4().hex[:8]}.mp3"
    try:
        response = groq_client.audio.speech.create(
            model="playai-tts",
            voice=voice,
            input=text,
            response_format="mp3"
        )
        async with aiofiles.open(audio_file, "wb") as f:
            if hasattr(response, "iter_bytes"):
                for chunk in response.iter_bytes():
                    await f.write(chunk)
            else:
                f.write(response)
        return f"/static/{audio_file.name}"
    except Exception as e:
        print(f"Groq TTS error: {e}")
        return None

# --------------------------
# Groq transcription
# --------------------------
async def transcribe_audio_groq(audio_bytes: bytes, mimetype: str = "audio/webm") -> str:
    if not groq_client:
        return ""
    try:
        response = groq_client.audio.transcriptions.create(
            file=("audio.webm", audio_bytes, mimetype),
            model="whisper-large-v3",
            response_format="json"
        )
        return response.text.strip()
    except Exception as e:
        print(f"Groq Whisper error: {e}")
        return ""

# --------------------------
# Conversation context
# --------------------------
def get_conversation_context(session_id: str, limit: int = 5) -> str:
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT user_message, agent_response FROM conversations "
            "WHERE session_id = ? ORDER BY timestamp DESC LIMIT ?",
            (session_id, limit)
        ).fetchall()
    context = []
    for row in reversed(rows):
        context.append(f"User: {row['user_message']}")
        context.append(f"Assistant: {row['agent_response']}")
    return "\n".join(context)

# --------------------------
# Save conversation
# --------------------------
async def save_conversation(session_id, user_id, user_message, agent_response, response_time_ms, mode):
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute('''
            INSERT INTO conversations
            (session_id, user_id, user_message, agent_response, response_time_ms, conversation_mode)
            VALUES (?, ?, ?, ?, ?, ?)
        ''', (session_id, user_id, user_message, agent_response, response_time_ms, mode))
        conv_id = cursor.lastrowid
        conn.commit()
        if chroma_collection:
            try:
                chroma_collection.add(
                    documents=[f"User: {user_message}\nAssistant: {agent_response}"],
                    metadatas=[{"session_id": session_id, "user_id": user_id, "conversation_id": str(conv_id)}],
                    ids=[f"conv_{conv_id}"]
                )
            except Exception as e:
                print(f"ChromaDB save error: {e}")
    return conv_id

# --------------------------
# AI response
# --------------------------
async def generate_ai_response(user_message: str, context: str = "") -> str:
    if not groq_client:
        return f"Echo: {user_message}"
    try:
        messages = [{"role": "system", "content": "You are a helpful AI assistant."}]
        if context:
            messages.append({"role": "system", "content": f"Previous context:\n{context}"})
        messages.append({"role": "user", "content": user_message})
        response = groq_client.chat.completions.create(
            model=GROQ_LLM_MODEL,
            messages=messages,
            max_tokens=200,
            temperature=0.7
        )
        return response.choices[0].message.content.strip()
    except Exception as e:
        print(f"Groq LLM error: {e}")
        return "Error processing request."

# --------------------------
# Chat endpoint (all 3 modes)
# --------------------------
@app.post("/chat")
async def chat(request: Request, background_tasks: BackgroundTasks = None):
    start_time = datetime.now()
    payload = await request.json()
    session_id = payload.get("session_id") or f"session_{uuid.uuid4().hex[:6]}"
    user_id = payload.get("user_id") or f"user_{uuid.uuid4().hex[:6]}"
    user_message = payload.get("user_message", "").strip()
    mode = payload.get("mode", "voice-to-voice")  # "voice-to-voice", "voice-to-text", "text-to-voice"
    voice = payload.get("voice", GROQ_DEFAULT_VOICE)

    if not user_message:
        return JSONResponse({"error": "Empty message"}, status_code=400)

    context = get_conversation_context(session_id)
    agent_response = await generate_ai_response(user_message, context)
    response_time_ms = int((datetime.now() - start_time).total_seconds() * 1000)

    # Save conversation asynchronously
    if background_tasks:
        background_tasks.add_task(save_conversation, session_id, user_id, user_message, agent_response, response_time_ms, mode)
    else:
        asyncio.create_task(save_conversation(session_id, user_id, user_message, agent_response, response_time_ms, mode))

    # Generate TTS only if needed
    audio_url = None
    if mode in ["voice-to-voice", "text-to-voice"]:
        audio_url = await generate_tts(agent_response, voice)

    return JSONResponse({
        "session_id": session_id,
        "user_id": user_id,
        "user_message": user_message,
        "agent_response": agent_response if mode != "voice-to-voice" else "",
        "audio_url": audio_url,
        "response_time_ms": response_time_ms
    })

# --------------------------
# Voice transcription endpoint
# --------------------------
@app.post("/transcribe")
async def transcribe_audio(
    audio: UploadFile = File(...),
    session_id: str = Form(...),
    user_id: str = Form(...),
    mode: str = Form("voice-to-voice"),
    voice: str = Form(GROQ_DEFAULT_VOICE),
    background_tasks: BackgroundTasks = None
):
    start_time = datetime.now()
    audio_bytes = await audio.read()

    transcript = None
    if mode != "voice-to-voice":  # skip transcription for VTV
        transcript = await transcribe_audio_groq(audio_bytes, audio.content_type)
        if not transcript:
            return JSONResponse({"error": "Transcription failed", "transcript": ""})

    context = get_conversation_context(session_id)
    message_input = transcript if transcript else ""
    agent_response = await generate_ai_response(message_input, context)
    response_time_ms = int((datetime.now() - start_time).total_seconds() * 1000)

    if background_tasks:
        background_tasks.add_task(save_conversation, session_id, user_id, message_input, agent_response, response_time_ms, mode)
    else:
        asyncio.create_task(save_conversation(session_id, user_id, message_input, agent_response, response_time_ms, mode))

    audio_url = None
    if mode in ["voice-to-voice"]:
        audio_url = await generate_tts(agent_response, voice)

    return JSONResponse({
        "transcript": transcript if transcript else "",
        "agent_response": agent_response,
        "audio_url": audio_url,
        "response_time_ms": response_time_ms
    })

# --------------------------
# Index & health
# --------------------------
@app.get("/", response_class=HTMLResponse)
async def index(request: Request):
    return templates.TemplateResponse("index.html", {"request": request})

@app.get("/health")
async def health_check():
    return JSONResponse({
        "status": "healthy",
        "groq_available": groq_client is not None
    })

# --------------------------
# Run server
# --------------------------
if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
