FROM node:20-alpine
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
COPY tests ./tests
RUN npm test
EXPOSE 3000
CMD ["npm", "start"]
