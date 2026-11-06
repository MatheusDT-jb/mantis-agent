using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Cae.Migrations.Sqlite.Migrations
{
    /// <inheritdoc />
    public partial class ConfirmExistingEmails : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // Email confirmation starts with this version: accounts created before it stay usable (planning/12 §2.1).
            migrationBuilder.Sql("UPDATE \"Users\" SET \"EmailConfirmed\" = 1;");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {

        }
    }
}
