FROM mcr.microsoft.com/dotnet/sdk:10.0 AS builder
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends rpm python3 && rm -rf /var/lib/apt/lists/*

FROM ubuntu:24.04 AS deb-test
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    libicu74 libssl3t64 libgssapi-krb5-2 zlib1g libx11-6 libice6 libsm6 libxext6 libxrender1 libxi6 \
    libxrandr2 libxcursor1 libfontconfig1 libgl1 fonts-dejavu-core xvfb xdotool imagemagick \
    tesseract-ocr tesseract-ocr-eng python3 libglib2.0-bin desktop-file-utils && rm -rf /var/lib/apt/lists/* \
    && useradd -m student

FROM fedora:44 AS rpm-test
RUN dnf install -y libicu openssl-libs krb5-libs zlib-ng-compat libX11 libICE libSM libXext libXrender libXi \
    libXrandr libXcursor fontconfig mesa-libGL dejavu-sans-fonts xorg-x11-server-Xvfb xdotool ImageMagick \
    tesseract tesseract-langpack-eng python3 desktop-file-utils shadow-utils util-linux && dnf clean all \
    && useradd -m student
