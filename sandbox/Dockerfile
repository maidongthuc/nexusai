# NEXUS AI sandbox: the container each conversation's agent runs code in.
# Built automatically by agent.py (again whenever this file changes):
#   docker build -t nexus-sandbox sandbox/
# The sandbox has no internet, so every library the agent may need must be installed here.
FROM python:3.12-slim

# Fonts: real fonts for documents, slides and their previews (Latin, Vietnamese, CJK basics).
RUN apt-get update \
    && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core fonts-liberation2 fonts-noto-core \
    && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir \
        pillow numpy pandas openpyxl matplotlib pypdf python-docx \
    && mkdir -p /workspace/uploads /workspace/outputs

# Anthropic's skills (anthropic-skills/, mounted read-only at /opt/anthropic-skills/<name>): docx, pdf,
# pptx, xlsx need LibreOffice, pandoc, poppler, qpdf, OCR and Node (docx, pptxgenjs).
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
        pandoc poppler-utils qpdf tesseract-ocr tesseract-ocr-vie nodejs npm gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g docx pptxgenjs react react-dom react-icons sharp \
    && npm cache clean --force
ENV NODE_PATH=/usr/local/lib/node_modules
RUN pip install --no-cache-dir \
        pdfplumber pdf2image pypdfium2 reportlab pytesseract defusedxml lxml python-pptx \
        imageio imageio-ffmpeg "markitdown[docx,pptx,xlsx,pdf]"

# The skill folders are read-only: no __pycache__ next to their scripts.
ENV PYTHONDONTWRITEBYTECODE=1
WORKDIR /workspace
CMD ["sleep", "infinity"]
