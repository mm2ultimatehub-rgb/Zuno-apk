FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    ANDROID_BUILD_TOOLS_VERSION=35.0.0 \
    JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 \
    PATH=/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/platform-tools:/usr/lib/jvm/java-17-openjdk-amd64/bin:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl unzip git openjdk-17-jdk-headless python3 \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /opt/android-sdk/cmdline-tools \
    && curl -fsSL https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip -o /tmp/android-tools.zip \
    && unzip -q /tmp/android-tools.zip -d /tmp/android-tools \
    && mv /tmp/android-tools/cmdline-tools /opt/android-sdk/cmdline-tools/latest \
    && rm -rf /tmp/android-tools /tmp/android-tools.zip \
    && yes | sdkmanager --sdk_root=/opt/android-sdk --licenses >/dev/null \
    && sdkmanager --sdk_root=/opt/android-sdk \
       "platform-tools" "platforms;android-35" "build-tools;35.0.0"

WORKDIR /app
COPY builder-api/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY builder-api/server.mjs ./server.mjs
COPY builder-api/verification.mjs ./verification.mjs
COPY builder-api/build-config.mjs ./build-config.mjs
COPY builder-api/GenerateIcons.java ./GenerateIcons.java
RUN javac GenerateIcons.java

ENV PORT=10000
EXPOSE 10000
CMD ["node", "server.mjs"]
