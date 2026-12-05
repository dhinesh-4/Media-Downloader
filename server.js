const express = require("express");
const axios = require("axios");
const cheerio = require("cheerio");
const { execFile, spawn } = require("child_process");
const util = require("util");
const execFileAsync = util.promisify(execFile);
const path = require("path");
const fs = require("fs");
const os = require("os");
const { randomUUID } = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "Public");
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";

// Resolve local Windows binaries if present, otherwise use system PATH (Linux/Docker)
function resolveBinary(winFilename, unixCommand) {
    const localPath = path.join(__dirname, winFilename);
    return fs.existsSync(localPath) ? localPath : unixCommand;
}

const YTDLP_BIN = resolveBinary("yt-dlp.exe", "yt-dlp");
const FFMPEG_BIN = resolveBinary("ffmpeg.exe", "ffmpeg");

// Optional cookies from env var (useful when cloud IPs hit bot checks)
function getCookiesArgs() {
    const rawCookies = process.env.YTDLP_COOKIES;
    if (!rawCookies || !rawCookies.trim()) return [];
    const cookiePath = path.join(os.tmpdir(), "ytdlp-cookies.txt");
    if (!fs.existsSync(cookiePath)) {
        const content = rawCookies.includes("\n")
            ? rawCookies
            : Buffer.from(rawCookies, "base64").toString("utf8");
        fs.writeFileSync(cookiePath, content, "utf8");
    }
    return ["--cookies", cookiePath];
}

// Store active downloads progress
const activeDownloads = {};

// Enable CORS for Vercel-hosted frontend
app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") {
        return res.sendStatus(204);
    }
    next();
});

app.use(express.static(PUBLIC_DIR));

app.get("/", (req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.get("/api/test", async (req, res) => {
    let ytdlpVersion = null;
    let ytdlpError = null;
    try {
        const { stdout } = await execFileAsync(YTDLP_BIN, ["--version"], { timeout: 5000 });
        ytdlpVersion = stdout.trim();
    } catch (e) {
        ytdlpError = e.message;
    }
    res.json({
        success: true,
        message: "Backend is working!",
        ytdlpVersion,
        ytdlpError
    });
});

app.get("/api/media", (req, res) => {

    const url = req.query.url;

    if (!url) {
        return res.status(400).json({
            error: "No URL provided"
        });
    }

    res.json({
        success: true,
        mediaType: "image",
        mediaUrl: "https://picsum.photos/500/300"
    });
});

app.get("/api/extract", async (req, res) => {
    let pageUrl = req.query.url;

    if (!pageUrl) {
        return res.status(400).json({
            error: "URL is required"
        });
    }

    if (!pageUrl.startsWith('http://') && !pageUrl.startsWith('https://')) {
        pageUrl = 'https://' + pageUrl;
    }

    let ytErrorMsg = null;

    try {
        // TIER 1: Advanced Extraction (YouTube, Twitter, Vimeo, etc.)
        try {
            const { stdout } = await execFileAsync(YTDLP_BIN, [
                "--dump-json",
                "--no-warnings",
                "--no-check-certificate",
                "--youtube-skip-dash-manifest",
                "--no-playlist",
                ...getCookiesArgs(),
                pageUrl
            ], { maxBuffer: 50 * 1024 * 1024, timeout: 45000 }); // 50MB buffer and no playlists
            
            const videoInfo = JSON.parse(stdout);

            const mediaObjects = [];
            const availableFormats = [];

            if (videoInfo.formats && videoInfo.formats.length > 0) {
                videoInfo.formats.forEach(f => {
                    let sizeStr = '';
                    const sizeBytes = f.filesize || f.filesize_approx;
                    if (sizeBytes) {
                        sizeStr = ` (${(sizeBytes / (1024 * 1024)).toFixed(1)}MB)`;
                    }

                    let label = f.format_note;
                    if (!label || label === "null" || label === "none") label = f.resolution;
                    if (!label || label === "null" || label === "none") label = f.height ? `${f.height}p` : "Media";

                    // Pre-merged Audio+Video
                    if (f.vcodec !== 'none' && f.acodec !== 'none') {
                        availableFormats.push({
                            url: f.url,
                            quality: `${label}${sizeStr}`,
                            type: 'video',
                            needsMerge: false
                        });
                    }
                    // Audio Only
                    else if (f.vcodec === 'none' && f.acodec !== 'none') {
                        availableFormats.push({
                            url: f.url,
                            quality: `Audio ${f.abr ? Math.round(f.abr) + 'kbps' : ''}${sizeStr}`,
                            type: 'audio',
                            needsMerge: false
                        });
                    }
                    // Video Only (High-Res Streams without Audio)
                    else if (f.vcodec !== 'none' && f.acodec === 'none') {
                        if (f.height >= 480) { // Hide low-res fragments to keep UI clean
                            availableFormats.push({
                                url: f.url,
                                format_id: f.format_id,
                                quality: `${label}${sizeStr}`,
                                type: 'video',
                                needsMerge: true
                            });
                        }
                    }
                });

                // Deduplicate by quality name (Reverse to prefer better encoding if name is same)
                const uniqueFormats = [];
                const seen = new Set();
                availableFormats.reverse().forEach(f => {
                    if (!seen.has(f.quality)) {
                        seen.add(f.quality);
                        uniqueFormats.push(f);
                    }
                });

                if (uniqueFormats.length > 0) {
                    mediaObjects.push({
                        type: 'video',
                        url: uniqueFormats[0].url, // default selected
                        formats: uniqueFormats,
                        thumbnail: videoInfo.thumbnail,
                        title: videoInfo.title
                    });
                }
            } 
            
            // Fallback for sites that just return a single url without formats array
            if (mediaObjects.length === 0 && videoInfo.url) {
                mediaObjects.push({ 
                    type: 'video', 
                    url: videoInfo.url, 
                    thumbnail: videoInfo.thumbnail, 
                    title: videoInfo.title,
                    formats: [{ url: videoInfo.url, quality: "Default Quality" }]
                });
            }

            if (mediaObjects.length > 0) {
                return res.json({
                    success: true,
                    count: mediaObjects.length,
                    isAdvanced: true,
                    images: mediaObjects
                });
            }
        } catch (ytError) {
            ytErrorMsg = (ytError.stderr || ytError.message || "").trim();
            console.log("yt-dlp fallback triggered. Reason:", ytErrorMsg);
        }

        // TIER 2: Fallback Static HTML Extraction
        const response = await axios.get(pageUrl, {
            timeout: 15000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
            }
        });

        const $ = cheerio.load(response.data);
        const mediaObjects = [];

        $("img, video, source").each((i, element) => {
            let src = $(element).attr("src") || $(element).attr("data-src") || $(element).attr("data-original") || $(element).attr("data-lazy-src");

            if (src && !src.startsWith("data:")) {
                try {
                    src = new URL(src, pageUrl).href;
                    if (!mediaObjects.find(m => m.url === src)) {
                        const isVideo = src.match(/\.(mp4|webm|ogg)$/i);
                        mediaObjects.push({ type: isVideo ? 'video' : 'image', url: src, title: "Extracted Media" });
                    }
                } catch {}
            }
        });

        res.json({
            success: true,
            count: mediaObjects.length,
            isAdvanced: false,
            images: mediaObjects
        });

    } catch (error) {
        const fetchMsg = error.response
            ? `HTTP ${error.response.status}`
            : error.message;
        const details = ytErrorMsg || fetchMsg;
        console.error("Extract failed:", { ytErrorMsg, fetchMsg });
        res.status(500).json({
            error: details ? `Failed to fetch page: ${details}` : "Failed to fetch page"
        });
    }
});

app.post("/api/start-download", async (req, res) => {
    const pageUrl = req.query.url;
    const formatId = req.query.format_id;
    const title = req.query.title || "video";

    if (!pageUrl || !formatId) {
        return res.status(400).send("URL and format_id are required.");
    }

    const taskId = req.query.taskId || randomUUID();
    const downloadDir = path.join(__dirname, "downloads", taskId);
    if (!fs.existsSync(downloadDir)) fs.mkdirSync(downloadDir, { recursive: true });
    const outputPath = path.join(downloadDir, `${taskId}.mp4`);

    if (!activeDownloads[taskId]) {
        activeDownloads[taskId] = {
            status: "downloading",
            percent: "0%",
            size: "Unknown",
            speed: "0MB/s",
            eta: "Calculating...",
            title: title.replace(/[^a-zA-Z0-9 ]/g, "").trim() || "video",
            process: null,
            url: pageUrl,
            formatId: formatId
        };
    } else {
        activeDownloads[taskId].status = "downloading";
    }

    // Respond immediately with the taskId
    res.json({ success: true, taskId });

    const ytdlpArgs = [
        "-f", `${formatId}+bestaudio`,
        "--merge-output-format", "mp4",
        "-o", outputPath,
        "--no-playlist",
        ...getCookiesArgs(),
        pageUrl
    ];
    if (FFMPEG_BIN !== "ffmpeg") {
        ytdlpArgs.splice(4, 0, "--ffmpeg-location", FFMPEG_BIN);
    }

    const dlProcess = spawn(YTDLP_BIN, ytdlpArgs);

    activeDownloads[taskId].process = dlProcess;

    dlProcess.stdout.on("data", (data) => {
        if (!activeDownloads[taskId]) return;
        if (activeDownloads[taskId].status !== "downloading" && activeDownloads[taskId].status !== "merging") return;

        const text = data.toString();
        const percentMatch = text.match(/(\d+\.\d+)%/);
        const sizeMatch = text.match(/of[ ~]*([0-9.]+[a-zA-Z]+)/);
        const speedMatch = text.match(/at[ ]*([0-9.]+[a-zA-Z]+\/s)/);
        const etaMatch = text.match(/ETA[ ]*([\d:]+)/);

        if (percentMatch) activeDownloads[taskId].percent = percentMatch[1] + "%";
        if (sizeMatch) activeDownloads[taskId].size = sizeMatch[1];
        if (speedMatch) activeDownloads[taskId].speed = speedMatch[1];
        if (etaMatch) activeDownloads[taskId].eta = etaMatch[1];
        
        if (text.includes("Merging formats into")) {
            activeDownloads[taskId].status = "merging";
            activeDownloads[taskId].percent = "100%";
        }
    });

    dlProcess.on("close", (code) => {
        if (!activeDownloads[taskId]) return;
        if (activeDownloads[taskId].status === "paused" || activeDownloads[taskId].status === "cancelled") return;

        if (code === 0 && fs.existsSync(outputPath)) {
            activeDownloads[taskId].status = "done";
        } else {
            activeDownloads[taskId].status = "error";
            activeDownloads[taskId].error = "Failed to download or merge file";
        }
    });
});

app.post("/api/pause", (req, res) => {
    const taskId = req.query.id;
    const task = activeDownloads[taskId];
    if (!task || task.status !== "downloading") return res.status(400).send("Cannot pause");

    if (task.process) {
        task.process.kill('SIGINT'); // gently stop yt-dlp to preserve .part files
    }
    task.status = "paused";
    res.json({ success: true });
});

app.post("/api/cancel", (req, res) => {
    const taskId = req.query.id;
    const task = activeDownloads[taskId];
    if (!task) return res.status(404).send("Not found");

    if (task.process) {
        try { task.process.kill('SIGKILL'); } catch(e){}
    }
    task.status = "cancelled";

    // Delete the entire isolated folder
    const downloadDir = path.join(__dirname, "downloads", taskId);
    fs.rm(downloadDir, { recursive: true, force: true }, () => {
        delete activeDownloads[taskId];
    });

    res.json({ success: true });
});

app.get("/api/progress", (req, res) => {
    const taskId = req.query.id;
    if (!activeDownloads[taskId]) return res.status(404).json({ error: "Task not found" });
    
    // Don't send the process object to the client
    const { process, ...clientData } = activeDownloads[taskId];
    res.json(clientData);
});

app.get("/api/download-file", (req, res) => {
    const taskId = req.query.id;
    if (!activeDownloads[taskId] || activeDownloads[taskId].status !== "done") {
        return res.status(400).send("File not ready");
    }

    const outputPath = path.join(__dirname, "downloads", taskId, `${taskId}.mp4`);
    const title = activeDownloads[taskId].title;
    
    res.download(outputPath, `${title}.mp4`, (err) => {
        if (err) console.error("Error sending file:", err);
        // Delete isolated folder
        const downloadDir = path.join(__dirname, "downloads", taskId);
        fs.rm(downloadDir, { recursive: true, force: true }, () => {
            delete activeDownloads[taskId];
        });
    });
});

app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
});