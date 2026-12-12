#!/bin/bash
# TripMate — scripted test scenarios against a running server (needs real API keys).
# Usage: ./tests/demo_tests.sh [BASE_URL]   (default http://localhost:3000)
BASE="${1:-http://localhost:3000}"
H="Content-Type: application/json"

echo "############ 0. Health check"
curl -s "$BASE/health"; echo; echo

echo "############ 1. Question that does NOT require tools"
curl -s -X POST "$BASE/chat" -H "$H" -d '{"message":"What is generally the best season to visit Cox'\''s Bazar?","sessionId":"demo1"}'; echo; echo

echo "############ 2. Question that MUST call tools (weather -> outfit reasoning)"
curl -s -X POST "$BASE/chat" -H "$H" -d '{"message":"Weather in Bangkok for the next 5 days, and what should I pack?","sessionId":"demo2"}'; echo; echo

echo "############ 3. Ambiguous request (agent asks a clarifying question)"
curl -s -X POST "$BASE/chat" -H "$H" -d '{"message":"I want to go somewhere nice","sessionId":"demo3"}'; echo; echo

echo "############ 4a. Failure scenario: invalid input (expect HTTP 400)"
curl -s -w "\n[HTTP %{http_code}]\n" -X POST "$BASE/chat" -H "$H" -d '{"sessionId":"demo4"}'; echo

echo "############ 4b. Failure scenario: nonexistent city (tool error handled gracefully)"
curl -s -X POST "$BASE/chat" -H "$H" -d '{"message":"What is the weather in Xyzzyville123?","sessionId":"demo5"}'; echo; echo

echo "############ 5. THE BIG ONE — full multi-tool trip plan (~10s)"
curl -s -X POST "$BASE/chat" -H "$H" -d '{"message":"I have a Bangladeshi passport. Plan a 4-day trip to Bangkok for 2 people in August under $600 total: visa, weather, top spots, food, hotels, outfits, budget and itinerary.","sessionId":"demo6"}'; echo
