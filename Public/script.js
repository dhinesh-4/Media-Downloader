const API_BASE = ((window.MEDIA_GRAB_CONFIG && window.MEDIA_GRAB_CONFIG.API_BASE_URL) || "").replace(/\/+$/, "");

// Paste button – clipboard shortcut
document.getElementById("pasteBtn").addEventListener("click", async () => {
    try {
        const text = await navigator.clipboard.readText();
        if (text) document.getElementById("urlInput").value = text;
    } catch (e) {
        // clipboard read may be blocked; silently ignore
    }
});

document.getElementById("fetchBtn")
    .addEventListener("click", async () => {

        const url = document.getElementById("urlInput").value;
        const preview = document.getElementById("preview");

        if (!url) {
            alert("Please enter a URL");
            return;
        }

        preview.classList.remove("empty");
        
        const btn = document.getElementById("fetchBtn");
        const originalBtnContent = btn.innerHTML;
        
        btn.innerHTML = `<div class="spinner"></div><span>Fetching Metadata...</span>`;
        btn.disabled = true;

        try {
            const response = await fetch(`${API_BASE}/api/extract?url=${encodeURIComponent(url)}`);
            const contentType = response.headers.get("content-type") || "";
            if (!contentType.includes("application/json")) {
                const text = await response.text();
                if (response.status === 404 && !API_BASE && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
                    throw new Error("Backend API URL is not configured in config.js (API_BASE_URL is empty).");
                }
                throw new Error(`Unexpected server response (${response.status}): ${text.slice(0, 120)}`);
            }
            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error || "Failed to fetch media");
            }

            if (!data.images || data.images.length === 0) {
                throw new Error("No media found on this page.");
            }

            let imagesHtml = '';
            data.images.forEach((mediaObj, index) => {
                let mediaElement = '';
                
                if (mediaObj.type === 'video') {
                    if (mediaObj.thumbnail) {
                        mediaElement = `<img src="${mediaObj.thumbnail}" alt="${mediaObj.title || 'Video Thumbnail'}" loading="lazy">`;
                    } else {
                        mediaElement = `<video src="${mediaObj.url}" autoplay loop muted playsinline></video>`;
                    }
                } else {
                    mediaElement = `<img src="${mediaObj.url}" alt="${mediaObj.title || 'Extracted Image'}" loading="lazy">`;
                }

                let detailsHtml = '';
                if (mediaObj.title || mediaObj.url) {
                    let formatsSelect = '';
                    if (mediaObj.formats && mediaObj.formats.length > 0) {
                        let options = mediaObj.formats.map(f => {
                            let clsStr = `format-pill ${f.type === 'audio' ? 'audio-pill' : 'video-pill'}`;
                            if (f.needsMerge) {
                                return `<a href="#" class="${clsStr}" data-url="${encodeURIComponent(url)}" data-format_id="${f.format_id}" data-title="${encodeURIComponent(mediaObj.title || 'video')}" data-merge="true">${f.quality}</a>`;
                            } else {
                                return `<a href="${f.url}" class="${clsStr}" data-merge="false" target="_blank" download>${f.quality}</a>`;
                            }
                        }).join('');
                        formatsSelect = `
                            <div class="format-pills" id="pills-${index}">
                                ${options}
                            </div>
                            <div class="progress-container" id="progress-${index}" style="display: none;">
                                <div class="progress-info">
                                    <span class="progress-status" id="status-${index}">Starting...</span>
                                    <span class="progress-stats" id="stats-${index}">0%</span>
                                </div>
                                <div class="progress-bar-bg">
                                    <div class="progress-bar-fill" id="fill-${index}" style="width: 0%"></div>
                                </div>
                                <div class="progress-controls" id="controls-${index}">
                                    <button class="control-btn pause-btn" id="pause-${index}">Pause</button>
                                    <button class="control-btn resume-btn" id="resume-${index}">Resume</button>
                                    <button class="control-btn cancel-btn" id="cancel-${index}">Cancel</button>
                                </div>
                            </div>
                        `;
                    } else if (mediaObj.url) {
                        let clsStr = `format-pill ${mediaObj.type === 'video' ? 'video-pill' : 'audio-pill'}`; // styling color
                        let pillText = mediaObj.type === 'video' ? 'Download Video' : 'Download Image';
                        formatsSelect = `
                            <div class="format-pills" id="pills-${index}">
                                <a href="${mediaObj.url}" class="${clsStr}" data-merge="false" target="_blank" download>${pillText}</a>
                            </div>
                        `;
                    }
                    
                    detailsHtml = `
                        <div class="media-details">
                            ${mediaObj.title ? `<div class="media-title" title="${mediaObj.title}">${mediaObj.title}</div>` : ''}
                            ${formatsSelect}
                        </div>
                    `;
                }

                imagesHtml += `
                    <div class="media-card-wrapper">
                        <div class="image-card">
                            ${mediaElement}
                        </div>
                        ${detailsHtml}
                    </div>
                `;
            });

            preview.innerHTML = `
                <div class="preview-content">
                    <div class="preview-header">
                        <h3 class="preview-title">Found ${data.count} Media Files</h3>
                    </div>
                    <div class="image-grid">
                        ${imagesHtml}
                    </div>
                </div>
            `;

            // Attach event listeners for merge downloads
            data.images.forEach((mediaObj, index) => {
                const pillsContainer = document.getElementById(`pills-${index}`);
                if (pillsContainer) {
                    const links = pillsContainer.querySelectorAll('a[data-merge="true"]');
                    links.forEach(link => {
                        link.addEventListener('click', async function(e) {
                            e.preventDefault();
                            
                            // Hide pills, show progress
                            pillsContainer.style.display = 'none';
                            const progContainer = document.getElementById(`progress-${index}`);
                            progContainer.style.display = 'block';
                            
                            const statusEl = document.getElementById(`status-${index}`);
                            const statsEl = document.getElementById(`stats-${index}`);
                            const fillEl = document.getElementById(`fill-${index}`);
                            
                            const pauseBtn = document.getElementById(`pause-${index}`);
                            const resumeBtn = document.getElementById(`resume-${index}`);
                            const cancelBtn = document.getElementById(`cancel-${index}`);

                            let currentTaskId = null;
                            let isPaused = false;
                            let interval = null;

                            const startDownload = async (taskId = null) => {
                                const q = `?url=${this.dataset.url}&format_id=${this.dataset.format_id}&title=${this.dataset.title}${taskId ? '&taskId=' + taskId : ''}`;
                                const startRes = await fetch(`${API_BASE}/api/start-download${q}`, { method: 'POST' });
                                const startData = await startRes.json();
                                if (!startData.success) throw new Error("Failed to start download");
                                return startData.taskId;
                            };

                            pauseBtn.onclick = async () => {
                                if (!currentTaskId) return;
                                await fetch(`${API_BASE}/api/pause?id=${currentTaskId}`, { method: 'POST' });
                                pauseBtn.style.display = 'none';
                                resumeBtn.style.display = 'block';
                                isPaused = true;
                                statusEl.innerText = "Paused";
                            };

                            resumeBtn.onclick = async () => {
                                if (!currentTaskId) return;
                                await startDownload(currentTaskId);
                                resumeBtn.style.display = 'none';
                                pauseBtn.style.display = 'block';
                                isPaused = false;
                            };

                            cancelBtn.onclick = async () => {
                                if (!currentTaskId) return;
                                await fetch(`${API_BASE}/api/cancel?id=${currentTaskId}`, { method: 'POST' });
                                clearInterval(interval);
                                progContainer.style.display = 'none';
                                pillsContainer.style.display = 'flex';
                                // Reset
                                fillEl.style.width = '0%';
                                statusEl.innerText = "Starting...";
                                statsEl.innerText = "0%";
                            };

                            try {
                                currentTaskId = await startDownload();
                                
                                // Poll progress
                                interval = setInterval(async () => {
                                    if (isPaused) return;

                                    const progRes = await fetch(`${API_BASE}/api/progress?id=${currentTaskId}`);
                                    const progData = await progRes.json();
                                    
                                    if (progData.error) {
                                        clearInterval(interval);
                                        statusEl.innerText = "Error";
                                        return;
                                    }
                                    
                                    if (progData.status === "downloading") {
                                        statusEl.innerText = "Downloading...";
                                        statsEl.innerText = `${progData.percent} (${progData.size} at ${progData.speed})`;
                                        fillEl.style.width = progData.percent;
                                    } else if (progData.status === "merging") {
                                        statusEl.innerText = "Merging Audio & Video...";
                                        statsEl.innerText = "Please wait";
                                        fillEl.style.width = "100%";
                                        fillEl.style.background = "var(--accent-color)";
                                        pauseBtn.style.display = 'none'; // cannot pause merge
                                    } else if (progData.status === "done") {
                                        clearInterval(interval);
                                        statusEl.innerText = "Complete!";
                                        statsEl.innerText = "";
                                        setTimeout(() => {
                                            progContainer.style.display = 'none';
                                            pillsContainer.style.display = 'flex';
                                            window.location.href = `${API_BASE}/api/download-file?id=${currentTaskId}`;
                                        }, 1000);
                                    } else if (progData.status === "error") {
                                        clearInterval(interval);
                                        statusEl.innerText = "Failed";
                                        statsEl.innerText = progData.error;
                                    }
                                }, 1000);
                            } catch (error) {
                                statusEl.innerText = "Failed to initiate download";
                            }
                        });
                    });
                }
            });
        } catch (err) {
            preview.innerHTML = `
                <div class="preview-content">
                    <div class="error-message">${err.message}</div>
                </div>
            `;
        } finally {
            btn.innerHTML = originalBtnContent;
            btn.disabled = false;
        }
    });