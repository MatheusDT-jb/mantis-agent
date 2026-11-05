using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Cae.Migrations.Postgres.Migrations
{
    /// <inheritdoc />
    public partial class RunsAsContainers : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // planning/13 §2: the old Runs table holds one execution per row, so it is renamed to Executions and
            // its children follow; a new Runs table is the container. Owners and run links are filled by the
            // RunsMigration startup job (planning/13 §3).
            migrationBuilder.DropForeignKey(name: "FK_Artifacts_Runs_RunId", table: "Artifacts");
            migrationBuilder.DropForeignKey(name: "FK_DelegatedTasks_Runs_RunId", table: "DelegatedTasks");
            migrationBuilder.DropForeignKey(name: "FK_Records_Runs_RunId", table: "Records");
            migrationBuilder.DropForeignKey(name: "FK_RunDocuments_Runs_RunId", table: "RunDocuments");
            migrationBuilder.DropForeignKey(name: "FK_RunDocuments_Documents_DocumentId", table: "RunDocuments");
            migrationBuilder.DropForeignKey(name: "FK_RunSteps_Runs_RunId", table: "RunSteps");
            migrationBuilder.DropForeignKey(name: "FK_Runs_GoldenSets_GoldenSetId", table: "Runs");
            migrationBuilder.RenameTable(name: "Runs", newName: "Executions");
            migrationBuilder.RenameTable(name: "RunDocuments", newName: "ExecutionDocuments");
            migrationBuilder.RenameTable(name: "RunSteps", newName: "ExecutionSteps");
            migrationBuilder.Sql("ALTER TABLE \"Executions\" RENAME CONSTRAINT \"PK_Runs\" TO \"PK_Executions\";");
            migrationBuilder.Sql("ALTER TABLE \"ExecutionDocuments\" RENAME CONSTRAINT \"PK_RunDocuments\" TO \"PK_ExecutionDocuments\";");
            migrationBuilder.Sql("ALTER TABLE \"ExecutionSteps\" RENAME CONSTRAINT \"PK_RunSteps\" TO \"PK_ExecutionSteps\";");
            migrationBuilder.RenameColumn(name: "RunId", table: "ExecutionDocuments", newName: "ExecutionId");
            migrationBuilder.RenameColumn(name: "RunId", table: "ExecutionSteps", newName: "ExecutionId");
            migrationBuilder.RenameColumn(name: "RunId", table: "Records", newName: "ExecutionId");
            migrationBuilder.RenameColumn(name: "RunId", table: "ReviewTasks", newName: "ExecutionId");
            migrationBuilder.RenameColumn(name: "RunId", table: "ChatMessages", newName: "ExecutionId");
            migrationBuilder.RenameColumn(name: "RunId", table: "Artifacts", newName: "ExecutionId");
            migrationBuilder.RenameColumn(name: "RunId", table: "AiUsages", newName: "ExecutionId");
            migrationBuilder.RenameColumn(name: "RunId", table: "DelegatedTasks", newName: "ExecutionId");
            migrationBuilder.RenameIndex(name: "IX_Runs_ShortId", table: "Executions", newName: "IX_Executions_ShortId");
            migrationBuilder.RenameIndex(name: "IX_Runs_GoldenSetId", table: "Executions", newName: "IX_Executions_GoldenSetId");
            migrationBuilder.RenameIndex(name: "IX_RunDocuments_DocumentId", table: "ExecutionDocuments", newName: "IX_ExecutionDocuments_DocumentId");
            migrationBuilder.RenameIndex(name: "IX_RunDocuments_RunId", table: "ExecutionDocuments", newName: "IX_ExecutionDocuments_ExecutionId");
            migrationBuilder.RenameIndex(name: "IX_RunSteps_RunId_DocumentName_Stage", table: "ExecutionSteps", newName: "IX_ExecutionSteps_ExecutionId_DocumentName_Stage");
            migrationBuilder.RenameIndex(name: "IX_Records_RunId_RecordId", table: "Records", newName: "IX_Records_ExecutionId_RecordId");
            migrationBuilder.RenameIndex(name: "IX_ReviewTasks_RunId_Status", table: "ReviewTasks", newName: "IX_ReviewTasks_ExecutionId_Status");
            migrationBuilder.RenameIndex(name: "IX_ChatMessages_RunId_At", table: "ChatMessages", newName: "IX_ChatMessages_ExecutionId_At");
            migrationBuilder.RenameIndex(name: "IX_Artifacts_RunId_Name", table: "Artifacts", newName: "IX_Artifacts_ExecutionId_Name");
            migrationBuilder.RenameIndex(name: "IX_AiUsages_RunId_DocumentName", table: "AiUsages", newName: "IX_AiUsages_ExecutionId_DocumentName");
            migrationBuilder.RenameIndex(name: "IX_DelegatedTasks_RunId_Status", table: "DelegatedTasks", newName: "IX_DelegatedTasks_ExecutionId_Status");
            migrationBuilder.AddColumn<Guid>(name: "RunId", table: "Executions", type: "uuid", nullable: true);
            migrationBuilder.AddColumn<int>(name: "Number", table: "Executions", type: "integer", nullable: false, defaultValue: 1);
            migrationBuilder.AddColumn<Guid>(name: "OwnerId", table: "Executions", type: "uuid", nullable: true);
            migrationBuilder.AddColumn<Guid>(name: "RunId", table: "Documents", type: "uuid", nullable: true);
            migrationBuilder.AddColumn<Guid>(name: "OwnerId", table: "Documents", type: "uuid", nullable: true);
            migrationBuilder.AddColumn<Guid>(name: "OwnerId", table: "GoldenSets", type: "uuid", nullable: true);

            migrationBuilder.CreateTable(
                name: "Runs",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "uuid", nullable: false),
                    OwnerId = table.Column<Guid>(type: "uuid", nullable: true),
                    Name = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: false),
                    ShortId = table.Column<string>(type: "character varying(20)", maxLength: 20, nullable: false),
                    GoldenSetId = table.Column<Guid>(type: "uuid", nullable: true),
                    LastExecutionId = table.Column<Guid>(type: "uuid", nullable: true),
                    CreatedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    UpdatedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    ArchivedAt = table.Column<DateTime>(type: "timestamp with time zone", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_Runs", x => x.Id);
                    table.ForeignKey(name: "FK_Runs_GoldenSets_GoldenSetId", column: x => x.GoldenSetId, principalTable: "GoldenSets",
                        principalColumn: "Id", onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.DropIndex(name: "IX_Documents_ContentHmac", table: "Documents");
            migrationBuilder.CreateIndex(name: "IX_Runs_ShortId", table: "Runs", column: "ShortId", unique: true);
            migrationBuilder.CreateIndex(name: "IX_Runs_OwnerId", table: "Runs", column: "OwnerId");
            migrationBuilder.CreateIndex(name: "IX_Runs_GoldenSetId", table: "Runs", column: "GoldenSetId");
            migrationBuilder.CreateIndex(name: "IX_Executions_OwnerId", table: "Executions", column: "OwnerId");
            migrationBuilder.CreateIndex(name: "IX_Executions_RunId_Number", table: "Executions", columns: new[] { "RunId", "Number" });
            migrationBuilder.CreateIndex(name: "IX_Documents_OwnerId", table: "Documents", column: "OwnerId");
            migrationBuilder.CreateIndex(name: "IX_Documents_RunId_ContentHmac", table: "Documents", columns: new[] { "RunId", "ContentHmac" });
            migrationBuilder.CreateIndex(name: "IX_GoldenSets_OwnerId", table: "GoldenSets", column: "OwnerId");

            migrationBuilder.AddForeignKey(name: "FK_Executions_GoldenSets_GoldenSetId", table: "Executions", column: "GoldenSetId", principalTable: "GoldenSets",
                principalColumn: "Id", onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(name: "FK_Executions_Runs_RunId", table: "Executions", column: "RunId", principalTable: "Runs",
                principalColumn: "Id", onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(name: "FK_ExecutionDocuments_Documents_DocumentId", table: "ExecutionDocuments", column: "DocumentId", principalTable: "Documents",
                principalColumn: "Id", onDelete: ReferentialAction.Restrict);
            migrationBuilder.AddForeignKey(name: "FK_ExecutionDocuments_Executions_ExecutionId", table: "ExecutionDocuments", column: "ExecutionId", principalTable: "Executions",
                principalColumn: "Id", onDelete: ReferentialAction.Cascade);
            migrationBuilder.AddForeignKey(name: "FK_ExecutionSteps_Executions_ExecutionId", table: "ExecutionSteps", column: "ExecutionId", principalTable: "Executions",
                principalColumn: "Id", onDelete: ReferentialAction.Cascade);
            migrationBuilder.AddForeignKey(name: "FK_Records_Executions_ExecutionId", table: "Records", column: "ExecutionId", principalTable: "Executions",
                principalColumn: "Id", onDelete: ReferentialAction.Cascade);
            migrationBuilder.AddForeignKey(name: "FK_Artifacts_Executions_ExecutionId", table: "Artifacts", column: "ExecutionId", principalTable: "Executions",
                principalColumn: "Id", onDelete: ReferentialAction.Cascade);
            migrationBuilder.AddForeignKey(name: "FK_DelegatedTasks_Executions_ExecutionId", table: "DelegatedTasks", column: "ExecutionId", principalTable: "Executions",
                principalColumn: "Id", onDelete: ReferentialAction.Cascade);
            migrationBuilder.AddForeignKey(name: "FK_Documents_Runs_RunId", table: "Documents", column: "RunId", principalTable: "Runs",
                principalColumn: "Id", onDelete: ReferentialAction.Restrict);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            throw new NotSupportedException("RunsAsContainers reshapes runs into runs + executions and can't be reverted: "
                + "restore the database backup taken before the upgrade.");
        }
    }
}
