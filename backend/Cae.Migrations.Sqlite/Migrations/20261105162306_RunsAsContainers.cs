using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Cae.Migrations.Sqlite.Migrations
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
            migrationBuilder.RenameTable(name: "Runs", newName: "Executions");
            migrationBuilder.RenameTable(name: "RunDocuments", newName: "ExecutionDocuments");
            migrationBuilder.RenameTable(name: "RunSteps", newName: "ExecutionSteps");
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
            migrationBuilder.AddColumn<Guid>(name: "RunId", table: "Executions", type: "TEXT", nullable: true);
            migrationBuilder.AddColumn<int>(name: "Number", table: "Executions", type: "INTEGER", nullable: false, defaultValue: 1);
            migrationBuilder.AddColumn<Guid>(name: "OwnerId", table: "Executions", type: "TEXT", nullable: true);
            migrationBuilder.AddColumn<Guid>(name: "RunId", table: "Documents", type: "TEXT", nullable: true);
            migrationBuilder.AddColumn<Guid>(name: "OwnerId", table: "Documents", type: "TEXT", nullable: true);
            migrationBuilder.AddColumn<Guid>(name: "OwnerId", table: "GoldenSets", type: "TEXT", nullable: true);

            migrationBuilder.CreateTable(
                name: "Runs",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "TEXT", nullable: false),
                    OwnerId = table.Column<Guid>(type: "TEXT", nullable: true),
                    Name = table.Column<string>(type: "TEXT", maxLength: 200, nullable: false),
                    ShortId = table.Column<string>(type: "TEXT", maxLength: 20, nullable: false),
                    GoldenSetId = table.Column<Guid>(type: "TEXT", nullable: true),
                    LastExecutionId = table.Column<Guid>(type: "TEXT", nullable: true),
                    CreatedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    UpdatedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    ArchivedAt = table.Column<DateTime>(type: "TEXT", nullable: true)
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

            migrationBuilder.AddForeignKey(name: "FK_Executions_Runs_RunId", table: "Executions", column: "RunId", principalTable: "Runs",
                principalColumn: "Id", onDelete: ReferentialAction.Restrict);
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
