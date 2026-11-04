using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Cae.Migrations.Postgres.Migrations
{
    /// <inheritdoc />
    public partial class AddPipelineMode : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "ModelsJson",
                table: "Runs",
                type: "text",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "PipelineMode",
                table: "Runs",
                type: "text",
                nullable: false,
                defaultValue: "hybrid");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "ModelsJson",
                table: "Runs");

            migrationBuilder.DropColumn(
                name: "PipelineMode",
                table: "Runs");
        }
    }
}
