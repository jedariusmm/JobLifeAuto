FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js JobLifeAuto.html jl_audio_1.js jl_audio_2.js ./
ENV NODE_ENV=production
EXPOSE 10000
CMD ["node", "server.js"]
