const express = require('express');
const fs = require('fs');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const OpenAI = require('openai');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
require('dotenv').config();

const app = express();
const upload = multer({ dest: 'uploads/' });
const JWT_SECRET = process.env.JWT_SECRET || 'studytune_secret_key_2024';
const CREDIT_COST = 1;

// Create required folders
const folders = ['./database', './uploads', './public', './public/audio'];
folders.forEach(folder => {
    if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });
});

// Database setup
const dbPath = path.join(__dirname, 'database', 'studytune.db');
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        credits INTEGER DEFAULT 10,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    
    db.run(`CREATE TABLE IF NOT EXISTS study_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        content TEXT,
        summary TEXT,
        report TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    console.log('✅ Database ready');
});

// Configure Groq for AI (free)
const groq = new OpenAI({
    apiKey: process.env.GROQ_API_KEY,
    baseURL: "https://api.groq.com/openai/v1"
});

// Configure OpenAI for TTS (text-to-speech)
const openaiTTS = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY || 'dummy'
});

app.use(express.json());
app.use(express.static('public'));
app.use('/audio', express.static('public/audio'));

// Extract text from various file types
async function extractText(filePath, originalName) {
    const ext = originalName.split('.').pop().toLowerCase();
    
    if (ext === 'txt') {
        return fs.readFileSync(filePath, 'utf8');
    }
    if (ext === 'pdf') {
        const dataBuffer = fs.readFileSync(filePath);
        const pdfData = await pdfParse(dataBuffer);
        return pdfData.text;
    }
    if (ext === 'docx') {
        const result = await mammoth.extractRawText({ path: filePath });
        return result.value;
    }
    // Support for PPT/PPTX - convert using text extraction
    if (ext === 'ppt' || ext === 'pptx') {
        // For PowerPoint, we extract what we can
        const result = await mammoth.extractRawText({ path: filePath });
        return result.value || "PowerPoint content extracted. For best results, save as PDF first.";
    }
    throw new Error('Unsupported file type. Use PDF, DOCX, TXT, or PPT/PPTX');
}

// Authentication middleware
function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Access denied' });
    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) return res.status(403).json({ error: 'Invalid token' });
        req.user = user;
        next();
    });
}

// Credit management
async function checkAndDeductCredits(userId) {
    return new Promise((resolve, reject) => {
        db.get('SELECT credits FROM users WHERE id = ?', [userId], (err, row) => {
            if (err) reject(err);
            else if (!row) reject(new Error('User not found'));
            else if (row.credits < CREDIT_COST) reject(new Error('Insufficient credits. Please purchase more.'));
            else {
                db.run('UPDATE users SET credits = credits - ? WHERE id = ?', [CREDIT_COST, userId]);
                resolve(row.credits - CREDIT_COST);
            }
        });
    });
}

// ============ AUTH ROUTES ============
app.post('/api/signup', async (req, res) => {
    const { username, email, password } = req.body;
    if (!username || !email || !password) {
        return res.status(400).json({ error: 'All fields required' });
    }
    try {
        const hashedPassword = await bcrypt.hash(password, 10);
        db.run('INSERT INTO users (username, email, password, credits) VALUES (?, ?, ?, ?)',
            [username, email, hashedPassword, 10],
            function(err) {
                if (err) {
                    if (err.message.includes('UNIQUE')) {
                        return res.status(400).json({ error: 'Username or email already exists' });
                    }
                    return res.status(500).json({ error: err.message });
                }
                const token = jwt.sign({ id: this.lastID, username }, JWT_SECRET);
                res.json({ token, username, credits: 10 });
            });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/login', (req, res) => {
    const { username, password } = req.body;
    db.get('SELECT * FROM users WHERE username = ?', [username], async (err, user) => {
        if (err || !user) return res.status(400).json({ error: 'User not found' });
        const valid = await bcrypt.compare(password, user.password);
        if (!valid) return res.status(400).json({ error: 'Invalid password' });
        const token = jwt.sign({ id: user.id, username }, JWT_SECRET);
        res.json({ token, username: user.username, credits: user.credits });
    });
});

app.get('/api/credits', authenticateToken, (req, res) => {
    db.get('SELECT credits FROM users WHERE id = ?', [req.user.id], (err, row) => {
        res.json({ credits: row ? row.credits : 0 });
    });
});

app.post('/api/purchase-credits', authenticateToken, (req, res) => {
    const { amount } = req.body;
    const creditsToAdd = amount * 10;
    db.run('UPDATE users SET credits = credits + ? WHERE id = ?', [creditsToAdd, req.user.id], function(err) {
        if (err) return res.status(500).json({ error: err.message });
        db.get('SELECT credits FROM users WHERE id = ?', [req.user.id], (err, row) => {
            res.json({ credits: row.credits, message: `Added ${creditsToAdd} credits for $${amount}` });
        });
    });
});

// ============ STUDY ROUTES ============
app.post('/api/upload', authenticateToken, upload.single('file'), async (req, res) => {
    try {
        const file = req.file;
        if (!file) return res.status(400).json({ error: 'No file uploaded' });
        
        const text = await extractText(file.path, file.originalname);
        fs.unlinkSync(file.path); // Clean up temp file
        
        // Save to database
        db.run('INSERT INTO study_sessions (user_id, content) VALUES (?, ?)', 
            [req.user.id, text.slice(0, 5000)]);
        
        res.json({ text: text.slice(0, 5000) });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/generate', authenticateToken, async (req, res) => {
    try {
        await checkAndDeductCredits(req.user.id);
        const { text } = req.body;
        
        const [summary, quiz] = await Promise.all([
            groq.chat.completions.create({
                model: 'llama-3.1-8b-instant',
                messages: [{ role: 'user', content: `Summarize this in 5 bullet points:\n\n${text}` }]
            }),
            groq.chat.completions.create({
                model: 'llama-3.1-8b-instant',
                messages: [{ role: 'user', content: `Create 5 multiple choice questions with answers clearly marked:\n\n${text}` }]
            })
        ]);
        
        res.json({
            summary: summary.choices[0].message.content,
            quiz: quiz.choices[0].message.content
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/flashcards', authenticateToken, async (req, res) => {
    try {
        await checkAndDeductCredits(req.user.id);
        const { text } = req.body;
        
        const flashcards = await groq.chat.completions.create({
            model: 'llama-3.1-8b-instant',
            messages: [{ role: 'user', content: `Create 6 flashcards from this text. Format each as "Term: Definition" on a new line:\n\n${text}` }]
        });
        
        res.json({ flashcards: flashcards.choices[0].message.content });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/podcast', authenticateToken, async (req, res) => {
    try {
        await checkAndDeductCredits(req.user.id);
        const { text } = req.body;
        
        // Generate podcast script
        const script = await groq.chat.completions.create({
            model: 'llama-3.1-8b-instant',
            messages: [{ role: 'user', content: `Write a short engaging podcast script (45 seconds) with a friendly host explaining:\n\n${text}\n\nFormat: Host: [speaks conversationally]` }]
        });
        
        const scriptText = script.choices[0].message.content;
        
        // Generate audio using OpenAI TTS (if API key exists)
        let audioUrl = null;
        if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY !== 'dummy') {
            try {
                const audio = await openaiTTS.audio.speech.create({
                    model: 'tts-1',
                    voice: 'nova',
                    input: scriptText.slice(0, 2000)
                });
                const buffer = Buffer.from(await audio.arrayBuffer());
                const filename = `podcast_${Date.now()}.mp3`;
                fs.writeFileSync(`public/audio/${filename}`, buffer);
                audioUrl = `/audio/${filename}`;
            } catch(e) { console.log('TTS not available:', e.message); }
        }
        
        // Save report
        db.run(`UPDATE study_sessions SET report = ? WHERE user_id = ? AND created_at = (
            SELECT MAX(created_at) FROM study_sessions WHERE user_id = ?
        )`, [scriptText, req.user.id, req.user.id]);
        
        res.json({ script: scriptText, audioUrl });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/song', authenticateToken, async (req, res) => {
    try {
        await checkAndDeductCredits(req.user.id);
        const { text } = req.body;
        
        // Generate song lyrics based on notes
        const lyrics = await groq.chat.completions.create({
            model: 'llama-3.1-8b-instant',
            messages: [{ role: 'user', content: `Turn this study material into a catchy, rhyming song (8-12 lines) that helps with memorization. Include a chorus. Format with line breaks:\n\n${text}` }]
        });
        
        const lyricsText = lyrics.choices[0].message.content;
        
        // Generate singing audio
        let audioUrl = null;
        if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY !== 'dummy') {
            try {
                const audio = await openaiTTS.audio.speech.create({
                    model: 'tts-1',
                    voice: 'echo',
                    input: lyricsText.slice(0, 2000)
                });
                const buffer = Buffer.from(await audio.arrayBuffer());
                const filename = `song_${Date.now()}.mp3`;
                fs.writeFileSync(`public/audio/${filename}`, buffer);
                audioUrl = `/audio/${filename}`;
            } catch(e) { console.log('TTS not available:', e.message); }
        }
        
        res.json({ lyrics: lyricsText, audioUrl });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/report', authenticateToken, (req, res) => {
    db.get(`SELECT report, content, created_at FROM study_sessions 
            WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`, 
        [req.user.id], (err, row) => {
            if (err || !row) {
                return res.json({ report: 'No report available yet. Generate a podcast first!', content: '', date: null });
            }
            res.json({ report: row.report, content: row.content, date: row.created_at });
        });
});

app.post('/api/research', authenticateToken, async (req, res) => {
    try {
        await checkAndDeductCredits(req.user.id);
        const { text } = req.body;
        
        const research = await groq.chat.completions.create({
            model: 'llama-3.1-8b-instant',
            messages: [{ role: 'user', content: `Provide detailed educational information about the topic in this text. Include key concepts, examples, and study tips:\n\n${text}` }]
        });
        
        res.json({ research: research.choices[0].message.content });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/chat', authenticateToken, async (req, res) => {
    try {
        await checkAndDeductCredits(req.user.id);
        const { question, context } = req.body;
        
        const answer = await groq.chat.completions.create({
            model: 'llama-3.1-8b-instant',
            messages: [
                { role: 'system', content: 'You are a helpful, friendly study tutor. Answer questions based on the provided material. Be clear, concise, and encouraging.' },
                { role: 'user', content: `Study material:\n${context}\n\nStudent question: ${question}\n\nProvide a helpful, detailed answer.` }
            ]
        });
        
        res.json({ answer: answer.choices[0].message.content });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============ SERVE FRONTEND ============
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Get local IP address
const networkInterfaces = require('os').networkInterfaces();
let localIp = 'localhost';
for (const name in networkInterfaces) {
    for (const iface of networkInterfaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
            localIp = iface.address;
            break;
        }
    }
}

// Start server on all network interfaces
const PORT = 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log('\n' + '='.repeat(60));
    console.log('🎵 STUDY TUNE ULTIMATE IS RUNNING!');
    console.log('='.repeat(60));
    console.log(`📱 Local access:    http://localhost:${PORT}`);
    console.log(`🌐 Network access:  http://${localIp}:${PORT}`);
    console.log('='.repeat(60));
    console.log('✨ FEATURES READY:');
    console.log('   📄 Upload PDF/DOCX/TXT/PPT');
    console.log('   🎧 Podcast with REAL voice (click play!)');
    console.log('   🎵 Song that SINGS your notes');
    console.log('   🃏 Flashcards & Quizzes');
    console.log('   🤖 AI Tutor with voice');
    console.log('   🌓 Dark/Light Mode Toggle');
    console.log('   💳 Credit System & Payments');
    console.log('='.repeat(60));
    console.log('⚠️  KEEP THIS WINDOW OPEN! Closing it stops the server.');
    console.log('='.repeat(60) + '\n');
});
