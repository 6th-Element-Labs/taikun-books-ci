FROM ghcr.io/berriai/litellm:v1.113.1@sha256:e66ca4822ce39747f4e27137370bc426d49432d5f0097ea23dfc4aafa4980aab
COPY deploy/customer/litellm.yaml /etc/books/litellm.yaml
