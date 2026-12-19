FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8080

WORKDIR /app

# Build context is the repository root of Anurag2293/alica.
COPY tools/alicaplan /app/tools/alicaplan
COPY services/compile_service /app/services/compile_service

RUN pip install --no-cache-dir /app/tools/alicaplan /app/services/compile_service \
    && useradd --create-home --uid 10001 alica

USER alica
EXPOSE 8080

CMD ["alica-compile-service"]
