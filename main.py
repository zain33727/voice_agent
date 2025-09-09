import os
import sqlite3
import json
import uuid
from pathlib import Path
from datetime import datetime, timedelta
from typing import Dict, Any
from fastapi import FastAPI, Request, HTTPException, BackgroundTasks, UploadFile, File, Form
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from dotenv import load_dotenv
import chromadb
import asyncio
import aiofiles

# Load environment variables
load_dotenv()
LIVEKIT_API_KEY = os.getenv("LIVEKIT_API_KEY")
LIVEKIT_API_SECRET = os.getenv("LIVEKIT_API_SECRET")
LIVEKIT_URL = os.getenv("LIVEKIT_URL")
GROQ_API_KEY = os.getenv("GROQ_API_KEY")
DEEPGRAM_API_KEY = os.getenv("DEEPGRAM_API_KEY")
ELEVENLABS_API_KEY = os.getenv("ELEVENLABS_API_KEY")
ELEVENLABS_VOICE = os.getenv("ELEVENLABS_VOICE", "alloy")

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "conversations.db"
CHROMA_PATH = BASE_DIR / "chroma_db"
static_path = BASE_DIR / "static"
templates_path = BASE_DIR / "templates"
static_path.mkdir(exist_ok=True)
templates_path.mkdir(exist_ok=True)

# Initialize clients
try:
    from groq import Groq
    groq_client = Groq(api_key=GROQ_API_KEY) if GROQ_API_KEY else None
except ImportError:
    groq_client = None

try:
    from deepgram import DeepgramClient, PrerecordedOptions
    dg_client = DeepgramClient(DEEPGRAM_API_KEY) if DEEPGRAM_API_KEY else None
except ImportError:
    dg_client = None

try:
    from elevenlabs.client import ElevenLabs
    from elevenlabs import VoiceSettings
    elevenlabs_client = ElevenLabs(api_key=ELEVENLABS_API_KEY) if ELEVENLABS_API_KEY else None
except ImportError:
    elevenlabs_client = None

try:
    from livekit.api import AccessToken, VideoGrants
except ImportError:
    AccessToken = None
    VideoGrants = None

# FastAPI setup
app = FastAPI(title="Real-Time Voice Agent", version="2.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.mount("/static", StaticFiles(directory=str(static_path)), name="static")
templates = Jinja2Templates(directory=str(templates_path))

# Models
class TokenRequest(BaseModel):
    room: str = "voice-agent-room"
    identity: str = "web-client"
    ttl_seconds: int = 3600

class ChatRequest(BaseModel):
    session_id: str
    user_id: str
    user_message: str
    mode: str = "voice-to-voice"
    tts_engine: str = "groq"

# Database helpers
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
            context_used TEXT DEFAULT '',
            conversation_mode TEXT DEFAULT 'voice',
            message_type TEXT DEFAULT 'conversation',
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
    cursor.execute('''
        CREATE TABLE IF NOT EXISTS user_preferences (
            user_id TEXT PRIMARY KEY,
            preferred_name TEXT,
            conversation_style TEXT,
            voice_speed REAL DEFAULT 1.0,
            preferred_topics TEXT,
            last_interaction DATETIME,
            total_sessions INTEGER DEFAULT 0,
            settings TEXT DEFAULT '{}'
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

# Token endpoint
@app.post("/token")
async def create_token(payload: TokenRequest):
    if AccessToken is None or VideoGrants is None:
        raise HTTPException(status_code=500, detail="livekit-server-sdk not installed")
    if not LIVEKIT_API_KEY or not LIVEKIT_API_SECRET:
        raise HTTPException(status_code=500, detail="LIVEKIT_API_KEY or LIVEKIT_API_SECRET missing")
    
    try:
        grant = VideoGrants(
            room_join=True, 
            room=payload.room, 
            can_publish=True, 
            can_subscribe=True, 
            can_publish_data=True
        )
        token = (AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET)
                .with_identity(payload.identity)
                .with_grants(grant)
                .with_ttl(timedelta(seconds=payload.ttl_seconds))
                .to_jwt())
        
        await init_user_session(payload.identity, payload.room)
        
        return JSONResponse({
            "token": token,
            "url": LIVEKIT_URL,
            "room": payload.room,
            "identity": payload.identity,
            "expires_at": (datetime.now() + timedelta(seconds=payload.ttl_seconds)).isoformat()
        })
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Token generation failed: {str(e)}")

async def init_user_session(user_id: str, session_id: str):
    with get_db_connection() as conn:
        conn.execute('''
            INSERT OR REPLACE INTO user_preferences
            (user_id, last_interaction, total_sessions)
            VALUES (?, ?, COALESCE((SELECT total_sessions FROM user_preferences WHERE user_id = ?), 0) + 1)
        ''', (user_id, datetime.now(), user_id))
        conn.execute('''
            INSERT OR REPLACE INTO user_sessions (session_id, user_id, start_time)
            VALUES (?, ?, ?)
        ''', (session_id, user_id, datetime.now()))
        conn.commit()

# TTS generation (streaming ready)
async def generate_tts(text: str, engine: str = "groq") -> str:
    if not text.strip():
        return None
    
    audio_file = static_path / f"tts_{uuid.uuid4().hex[:8]}.mp3"
    
    if engine == "elevenlabs" and elevenlabs_client:
        try:
            response = elevenlabs_client.generate(
                text=text,
                voice=ELEVENLABS_VOICE,
                voice_settings=VoiceSettings(stability=0.7, similarity_boost=0.5, style=0.0, use_speaker_boost=True)
            )
            async with aiofiles.open(audio_file, "wb") as f:
                for chunk in response:
                    await f.write(chunk)
            return f"/static/{audio_file.name}"
        except Exception as e:
            print(f"ElevenLabs TTS error: {e}")
            return None
    elif engine == "groq" and groq_client:
        try:
            response = groq_client.audio.speech.create(
                model="playai-tts",
                voice="Arista-PlayAI",
                input=text,
                response_format="mp3"
            )
            async with aiofiles.open(audio_file, "wb") as f:
                for chunk in response.iter_bytes():
                    await f.write(chunk)
            return f"/static/{audio_file.name}"
        except Exception as e:
            print(f"Groq TTS error: {e}")
            return None
    return None

# Transcription
async def transcribe_audio_deepgram(audio_bytes: bytes, mimetype: str = "audio/webm") -> str:
    if not dg_client:
        return "[Deepgram not available]"
    
    try:
        options = PrerecordedOptions(
            model="nova-2",
            language="en-US",
            punctuate=True,
            diarize=False,
        )
        response = dg_client.listen.prerecorded.v("1").transcribe_file(
            {"buffer": audio_bytes},
            options
        )
        transcript = response["results"]["channels"][0]["alternatives"][0]["transcript"]
        return transcript.strip()
    except Exception as e:
        print(f"Deepgram transcription error: {e}")
        return "[Transcription failed]"

# Save conversation helper
async def save_conversation(session_id: str, user_id: str, user_message: str, 
                          agent_response: str, response_time_ms: int, context_used: str = "",
                          mode: str = "voice", metadata: dict = None):
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute('''
            INSERT INTO conversations
            (session_id, user_id, user_message, agent_response, response_time_ms, context_used, conversation_mode, metadata)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ''', (
            session_id, user_id, user_message, agent_response, 
            response_time_ms, context_used, mode, json.dumps(metadata or {})
        ))
        conv_id = cursor.lastrowid
        
        cursor.execute('''
            UPDATE user_sessions
            SET total_messages = total_messages + 1,
                avg_response_time = (
                    SELECT AVG(response_time_ms) FROM conversations WHERE session_id = ?
                )
            WHERE session_id = ?
        ''', (session_id, session_id))
        conn.commit()

        if chroma_collection:
            try:
                chroma_collection.add(
                    documents=[f"User: {user_message}\nAssistant: {agent_response}"],
                    metadatas=[{
                        "session_id": session_id,
                        "user_id": user_id,
                        "timestamp": datetime.now().isoformat(),
                        "response_time_ms": response_time_ms,
                        "mode": mode,
                        "conversation_id": str(conv_id)
                    }],
                    ids=[f"conv_{conv_id}"]
                )
            except Exception as e:
                print(f"ChromaDB save error: {e}")
    
    return conv_id

# Generate AI response
async def generate_ai_response(user_message: str, context: str = "") -> str:
    if not groq_client:
        return f"Echo: {user_message}"
    
    try:
        messages = [
            {"role": "system", "content": "You are a helpful AI assistant. Keep responses concise and conversational."}
        ]
        if context:
            messages.append({"role": "system", "content": f"Previous context:\n{context}"})
        messages.append({"role": "user", "content": user_message})
        
        response = groq_client.chat.completions.create(
            model=os.getenv("GROQ_LLM_MODEL", "llama-3.3-70b-versatile"),
            messages=messages,
            max_tokens=200,
            temperature=0.7
        )
        return response.choices[0].message.content.strip()
    except Exception as e:
        print(f"Groq LLM error: {e}")
        return "I'm having trouble processing your request right now."

# Get conversation context
def get_conversation_context(session_id: str, limit: int = 5) -> str:
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT user_message, agent_response FROM conversations "
            "WHERE session_id = ? ORDER BY timestamp DESC LIMIT ?",
            (session_id, limit)
        ).fetchall()
    
    context_parts = []
    for row in reversed(rows):
        context_parts.append(f"User: {row['user_message']}")
        context_parts.append(f"Assistant: {row['agent_response']}")
    
    return "\n".join(context_parts)

# Transcribe endpoint (voice-to-text / voice-to-voice)
@app.post("/transcribe")
async def transcribe_audio(
    audio: UploadFile = File(...),
    session_id: str = Form(...),
    user_id: str = Form(...),
    mode: str = Form("voice-to-voice"),
    tts_engine: str = Form("groq"),
    background_tasks: BackgroundTasks = None
):
    start_time = datetime.now()
    audio_bytes = await audio.read()
    transcript = await transcribe_audio_deepgram(audio_bytes, audio.content_type)
    
    if not transcript or transcript.startswith("["):
        return JSONResponse({"error": "Transcription failed", "transcript": transcript})
    
    context = get_conversation_context(session_id)
    agent_response = await generate_ai_response(transcript, context)
    response_time_ms = int((datetime.now() - start_time).total_seconds() * 1000)
    
    if background_tasks:
        background_tasks.add_task(
            save_conversation,
            session_id, user_id, transcript, agent_response, 
            response_time_ms, context[:200], mode
        )
    else:
        asyncio.create_task(
            save_conversation(
                session_id, user_id, transcript, agent_response,
                response_time_ms, context[:200], mode
            )
        )
    
    audio_url = None
    if mode in ("voice-to-voice", "text-to-voice"):
        audio_url = await generate_tts(agent_response, tts_engine)
    
    return JSONResponse({
        "transcript": transcript,
        "agent_response": agent_response,
        "audio_url": audio_url,
        "response_time_ms": response_time_ms
    })

# Chat endpoint (text-to-voice)
@app.post("/chat")
async def chat(request: ChatRequest, background_tasks: BackgroundTasks):
    start_time = datetime.now()
    context = get_conversation_context(request.session_id)
    agent_response = await generate_ai_response(request.user_message, context)
    response_time_ms = int((datetime.now() - start_time).total_seconds() * 1000)
    
    if background_tasks:
        background_tasks.add_task(
            save_conversation,
            request.session_id, request.user_id, request.user_message, 
            agent_response, response_time_ms, context[:200], request.mode
        )
    else:
        asyncio.create_task(
            save_conversation(
                request.session_id, request.user_id, request.user_message,
                agent_response, response_time_ms, context[:200], request.mode
            )
        )
    
    audio_url = None
    if request.mode in ("voice-to-voice", "text-to-voice"):
        audio_url = await generate_tts(agent_response, request.tts_engine)
    
    return JSONResponse({
        "session_id": request.session_id,
        "user_message": request.user_message,
        "agent_response": agent_response,
        "response_time_ms": response_time_ms,
        "audio_url": audio_url
    })

# Index page
@app.get("/", response_class=HTMLResponse)
async def index(request: Request):
    return templates.TemplateResponse("index.html", {"request": request})

# Health check
@app.get("/health")
async def health_check():
    return JSONResponse({
        "status": "healthy",
        "groq_available": groq_client is not None,
        "deepgram_available": dg_client is not None,
        "elevenlabs_available": elevenlabs_client is not None,
        "livekit_configured": bool(LIVEKIT_API_KEY and LIVEKIT_API_SECRET)
    })

# Startup event
@app.on_event("startup")
async def startup_event():
    print("Voice Agent API starting...")
    init_database()
    print("Database initialized")
    if groq_client:
        print("✓ Groq client configured")
    if dg_client:
        print("✓ Deepgram client configured") 
    if elevenlabs_client:
        print("✓ ElevenLabs client configured")
    if LIVEKIT_API_KEY:
        print("✓ LiveKit configured")
    print("Startup complete. API ready.")

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
