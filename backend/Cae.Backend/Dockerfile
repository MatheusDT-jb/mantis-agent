# Build context: repository root (needs aspire/ServiceDefaults and golden_records)
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY aspire/ServiceDefaults/ aspire/ServiceDefaults/
COPY backend/ backend/
RUN dotnet publish backend/Cae.Backend/Cae.Backend.csproj -c Release -o /out /p:UseAppHost=false

FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=build /out .
COPY ["golden_records/golden records.csv", "/app/seed/golden records.csv"]
RUN mkdir -p /data && chown -R app:app /data
ENV ASPNETCORE_URLS=http://+:8080 \
    Cae__DataDirectory=/data \
    Cae__GoldenSeedPath="/app/seed/golden records.csv"
USER app
EXPOSE 8080
ENTRYPOINT ["dotnet", "Cae.Backend.dll"]
